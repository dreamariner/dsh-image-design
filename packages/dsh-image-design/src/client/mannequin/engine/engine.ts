// issue 011 M1 / M2 / M3 / M4：XPBD 刚体引擎（刚体、积分、关节锚点、角限位、接触与摩擦、
// 驱动、意图软约束、力矩上限、舒适度场）。
//
// 路线：small-step XPBD（Müller 等 2020）。每个子步一次积分加一次约束投影，速度由位置
// 差分得到。平衡控制器在 balance.ts（根驱动与关节驱动经 setDrive 喂进来）；意图柔度、
// 力矩 / 力上限与舒适度场（M4）都在速度级求解里。
//
// 位置级与速度级各解一次，同一个 G：
//   · 位置级：锚点、接触、限位行（铰链轴对齐 / 量程 / 摆锥 / 扭转）放进同一个系统一次解。
//     解出来的冲量拆成两份：锚点对「预测间隙」的响应进速度；限位行与接触行本身、连同它们
//     带出的锚点跟随只挪位置、不进速度。
//   · 速度级：右端换成速度。锚点相对速度归零；单边限位行只去掉「还在往限位里走」的相对
//     角速度，双边行（铰链轴对齐）去掉错位速率；接触行去掉超出「间隙 / h」的逼近速度
//     （预测接触，防穿透），摩擦按垫按库仑锥夹取；关节 / 根 / 舒适度驱动是带柔度的软行，
//     超过输出上限的驱动撤行改施加恒力（主动器饱和）。
//   撞上限位不弹回，也不会因为把关节从限位上推开而凭空多出动能。
//
// 约定：
//   · 刚体朝向 d = 相对绑定姿态的旋转（世界系），绑定姿态下是单位四元数；
//   · 关节锚点、接触行与激活的角限位行放进同一个线性系统一次求解（主动集迭代），没有随机
//     量，顺序固定，所以是确定性的；
//   · 陀螺项 ω × Iω 用隐式一步积分；
//   · 钉住（pinned）的刚体逆质量与逆惯量按 0 算，只给别的刚体当支点。
//
// 用实测换来的纪律（每一条都是踩出来的，日期是实测那天）：
//   1. 锚点约束必须按三个分量解（2026-12-18）。沿连线方向各投一次的 Gauss-Seidel 在小惯量
//      体段上一轮只消掉两成间隙，残留间隙每子步被拉回时约束力做正功，机械能无界上涨。
//   2. 单轮修正量要封顶（2026-12-18）。一步转几十度的修正远超线性区，残差到下一子步会变成
//      凭空的动能。限位与锚点也不能分开解，否则两者互相把对方拉回原位。
//   3. 限位不能靠「位置修正 → 速度差分」止动（2026-12-18）。关节停在限位上、相对角速度正在
//      离开限位时，位置级修正与该角速度同向，等于给关节加速：实测髋后伸撞到 30° 后每子步涨
//      0.03 到 0.07J，全身释放 2 秒涨到 1866J。挪位置与改速度分开后，速度级每一步的能量变化
//      恒为 −½·vᵀG⁻¹v。
//   4. 自由运动的预测：质心按 v_com·h 直走，刚体绕质心转，原点由质心反推（2026-12-19）。质心
//      位移必须恰好是 v_com·h，位置差分出来的质心速度才不被预测本身改动。锚点跟着体段转出来
//      的弧线矢高（½h²·ω×(ω×ρ)）留在间隙里，只挪位置，不进速度。预测与陀螺步都要保持质心
//      速度不变：两处各差一个二阶项时，被约束投影吃进去后折算成假力，对质心做功，折算成
//      每秒 O(1)，与步长无关。
//   5. 「只挪位置」的那一份必须连锚点的跟随一起算（2026-12-18）。限位行把子体段绕质心挪回
//      限位，锚点会被带开一段 s；这段间隙若由进速度的锚点冲量去合，等于把挪动量当成速度
//      s/h 加给相邻体段，每子步注入 ½·sᵀG⁻¹s/h²（实测零重力、膝停在过伸锁上时每子步
//      +2e-5J）。做法是同一轮里再解一次纯锚点系统（进速度），整体解减掉它就是跟随（只挪
//      位置）。纯锚点解不能沿用带限位行的组装代码：限位行的耦合项写在第 3n 列之后，矩阵阶数
//      缩回 3n 后下标按行主序回绕进锚点块，实测把髋关节那一行污染成 a[19][0] = 0.521，分解
//      失败后代码拿半截解当跟随冲量，能量泵得更凶。
//   6. 按体段累加冲量时，每个体段要占 6 个槽（线性 3 + 角向 3），步长是 6 不是 3（2026-12-18）。
//      步长写成 3 时相邻体段的槽位重叠（体段 i 的角向槽就是体段 i+1 的线性槽），单关节体段
//      看不出来，两个以上关节挂在同一体段上时冲量串到隔壁，间隙一轮放大 30 倍（实测 1e-6 的
//      间隙修正后变成 6e-5）。
//   7. 接触点的力臂要从世界系质心量起（2026-12-18）。comOffset 给的是「质心相对原点的偏移」，
//      少加一个体段原点 x，力臂就整体偏了 x（实测脚的接触力臂 x 分量错成 0.22 m，推 1 mm 只
//      抬起来 0.002 mm，物体一路穿过地面）。
//   8. 接触的推出量要拆（2026-12-18）。只有「逼近速度解释得了的那部分穿透」进速度（它正好把
//      逼近速度消掉，是一次非弹性碰撞）；其余穿透只挪位置。不拆的话，限位行每把体段往地面里
//      挪 0.8 mm，下一子步接触就把它推出来，折算成 0.77 m/s 的凭空速度，全身落地 1 秒动能从
//      177J 涨到 1433J。
//   9. 进速度的那一份右端 = 「存储速度带来的相对运动」（锚点 −Ċ·h），再扣掉本子步前面几轮
//      已经消掉的量（2026-12-19）。右端永远是「还剩多少相对速度」，每一轮的动能变化恒为
//      −½·ĊᵀG⁻¹Ċ ≤ 0。预测间隙里其余的部分（子步开始前就有的残余、自由预测的向心矢高、限位行
//      的修正）一律只挪位置。四条实测教训：
//      · 残余间隙进速度：撞击时牛顿步的二阶残差能到 1.7 mm，下一子步把它拉回就按 ½(C/h)²
//        注入动能（每个子步 +1.5J）。按分量截断 −Ċ·h 也不行（分量缩放破坏 G⁻¹ 的正定性，仍有
//        +0.3J）。
//      · 多轮重复施加：一个子步最多三轮，三轮之间存储的 v / w 不变，不记账就把同一份修正施加
//        两三遍（第二轮起每个子步 +0.3J 到 +13J）。
//      · 向心矢高进速度：把矢高当作约束该提供的加速度时带进 +½(h·a)²G⁻¹，量级 ∝ ω⁴；脚落地
//        瞬间被打到 25 到 80 rad/s，这一项就是每轮 +0.3 到 0.7J。挪位置后这一项变成速度级求解
//        里 −½(S/h)²G⁻¹ 的耗散，快转的体段会被多阻尼一点，换来能量不增。
//      · 接触也不进速度：位置级把穿透推出去只挪位置，法向速度与摩擦一律在速度级求解
//        （非弹性，预测接触）。位置级的线性化在撞击时残差到毫米级，接触带进速度后单轮能
//        灌进 +16 到 +22J。质心位置差分还要扣掉「只挪位置」那一份给质心的线位移（tele），
//        否则挪位置也产速度。
//  10. 速度从质心位置差分取，不从原点位置差分取（2026-12-19）。约束绕质心转体段，原点跟着挪，
//      原点差分里会多出 ω₀ × Δc（角速度 × 约束给的转角 × 质心偏移）；这一项只有把「只挪位置」
//      那一份也按同样的口径扣掉才消得掉。落地实测：脚每个子步多出 0.25 到 3 m/s 的假速度，
//      整个人偶的能量在第二轮起每子步涨 0.3 到 13 J，随后穿地。
//  11. 单边行解出来是「拉」的一律在施加之前停用并重解（2026-12-20）：接触 μ < 0，限位 μ > 0。
//      限位行在系统里是等式，别的行会要求关节转到限位之外去配合它们，解出来就是「拉」。早先
//      限位行照常施加、事后才停用这一行，等于每个子步都把关节往外拽一段：落定后脊柱与髋的
//      摆动限位一直停在限位上，每子步被拽出去又被别的行拉回来，人偶抽搐不停。
//  12. 位置级把间隙带宽内的接触也放进系统，右端为 0（2026-12-20）。它是「不许再往里走」的
//      闸门：限位行的挪动、锚点的跟随都会把体段往碰撞体里推（实测落定后大腿末端每子步被脊柱
//      与髋的限位行压进地面 0.3 到 0.6mm），不在系统里的接触要等下一子步才把穿透顶出来，
//      抬高的势能是白捡的，位置级因此每子步涨 0.03J，3 到 4 秒落不了定。右端为 0 的行解出来
//      若是「拉」（体段正在离开）就停用。
//  13. 位置级的限位行是硬的，不带柔度（2026-12-20）。中途试过给单边限位行加相对柔度（对角元乘
//      1 + 0.1），理由是「硬限位每轮把体段往碰撞体里推 2mrad，下一子步接触再顶出来，人偶微微
//      抽搐」。那个抽搐后来由纪律 12（间隙带内的接触也进位置级系统）解决了，柔度反而成了慢速
//      电机：脚被静摩擦钉住之后，限位行每子步修掉 91% 的违反量，2 秒多把骨盆抬高 3cm、机械能
//      涨 4J；柔度设成 0 后机械能单调下降。
//  14. 子步的最后要有一轮只含锚点与接触的收尾（2026-12-20）。检测在每轮挪动之前，最后几轮的
//      限位挪动可能把体段推进碰撞体；收尾轮保证子步结束时没有残留穿透。
//  15. 碰撞体的内部法线朝最近的那个面（2026-12-20）：点在上半部，最近的顶面就在 +y。这一条
//      是反过来的教训：开发中途我把盒与圆柱的内部法线方向改反了，理由是「最近的面在坐标的
//      哪一侧就往哪一侧推」，其实原写法才是对的，改正回来。
//  16. 多点接触的摩擦按「垫」算：同一对体段之间、法线相近的全部受压接触合成一块，摩擦锥只查
//      一条（切向合力 ≤ μ × 法向力合计，偏航力矩 ≤ μ × 法向力合计 × 垫半径）（2026-12-20）。
//      静摩擦是速度级主解里的软行（垫心两条切向行 + 绕法线的偏航行，对角元带柔度），与锚点、
//      限位、驱动、法向行一起解；解完查锥面，出锥的垫撤掉对应的行重解，撤掉的垫改走后置动摩擦。
//      四条实测教训：
//      · 逐接触点夹取不行：脚跟扛了大半法向力，受力小的点先出锥，脚只剩一个点能撑，绕着它
//        转（站立时双脚以 4.5cm/s 向外滑）。
//      · 只在速度解之后按体段自身的等效质量停一下不行：腿对脚的牵引是通过同一子步的锚点约束
//        传过来的，摩擦不在同一个系统里就压不住这条链（实测脚踝处速度 0.1 到 0.3m/s 来回抖，
//        脚以 1.6cm/s 匀速前滑）。
//      · 硬摩擦行放进主解不行：落地瞬间法向冲量被耦合出 −74 N·s 的假「拉」，单边检查只好停用
//        接触，人偶穿地。带柔度后系统不会过约束。
//      · 单独再解一次不行（垫行与被压接触的法向等式行一起解）：过约束，平板在 15° 斜面上变成
//        绕接触面一条线滚的极限环（角速度恒为 0.055 rad/s，切向冲量需求是锥的十倍）。
//  17. 关节驱动是纯力偶，根驱动是骨盆与支撑体段之间的一对内力（2026-12-20）。两类行都往线
//      冲量里加 n·m 时，每个子步给体段一对方向相反的假推力（髋驱动 40 N·m 时骨盆每秒被推走
//      3 m/s，站立一开机就炸）。根驱动不能挂在天上（骨盆得多少力、支撑体段就反向得多少，
//      靠接触与摩擦传到地面），平衡控制器的根目标要按「当前骨盆位置 + 偏差」定，不能对偏差
//      做积分（偏差跟不上时目标一路跑出去，实测 0.3 秒跑出 1.5 米）。
//  18. 速度级求解的早退条件要把驱动行与静摩擦行算上（2026-12-20）。早先只看限位与接触，
//      站立时法向支撑被位置级接走、接触行不活跃，整轮就跳过：驱动、锚点、静摩擦全没解，
//      重力每子步留下 −g·h 的速度，3 个子步一个循环地抖。
//  19. 位置级的锚点投影会把被接触顶起来的脚顺带挪一点切向（2026-12-20）。速度级的静摩擦行
//      只能把切向速度清零，管不了已经挪过的位置（实测 8 倍增益下每子步 4μm，约 4mm/s，增益
//      越小越快）。垫的位置投影放在子步末尾单独解一轮，冲量全记成 tele（不进速度），带三道
//      护栏：有超过 1mm 穿透的撞击子步整轮跳过；只投影每子步切向位移不超过 3e-5m 的慢爬垫；
//      体段之间的自碰撞垫不投影（投影它们会与锚点、自碰撞行互相拉锯，布娃娃 4 秒还在动）。
//  20. 力矩上限不能靠缩驱动右端（2026-12-21）。驱动行带柔度，右端缩到 0 时它变成「相对速度
//      归零」的强刹车，别的驱动经锚点传来的反作用力矩照样让它输出几十 N·m（实测把肩上限
//      压到 3.5 N·m，首帧仍输出 61.9 N·m）。饱和的做法是撤掉驱动的行，把夹到上限的冲量按
//      超限那一刻的方向当恒力先加给体段，别的行按「已经受了这股恒力」重解。
//  21. 意图柔度要做成串联柔度（2026-12-21）：kp_eff = 1 / (1/kp + compliance)，kd 按同一
//      比例缩放（阻尼比不变）。别把柔度直接加到对角元上（α/h²）：被硬接触顶住时输出力矩
//      会随 h² 一起缩到 0，而柔度大时连自由空间里的刚度也不对。被接触顶住时输出力矩 ∝ kp_eff。
//  22. 舒适度场的轴向量别借用会被 angularInvMass 覆写的暂存（2026-12-21）：angularInvMass
//      把 out 参数写进 _v4 并改 _q，n 写成 _v4 时整个轴被换成 I⁻¹u（分量放大 400 倍，行
//      不再是单位轴；实测 kp=30 也把肘顶在 127.5° 的起步线上不动）。改成 _v5 后平衡点回到
//      理论值：kp=300 时 136.01°（640·(140−θ)=300·(θ−127.5)）。
//  23. 正间隙的预测闸门右端是 −gap（2026-12-21，修正纪律 12 的「右端为 0」）。写成 0 等于
//      把还在 4mm 间隙带里的接触焊成刚性等式（Δgap = 0），别的约束一动就隔着空气顶住体段；
//      写成 −gap 才是「允许合拢到零」的闸门，解出拉时由单边检查撤掉。主动集收尾前要清掉
//      本子步早先的接触禁用表，否则收尾检测看不到已停用的地面接触，位置级摩擦垫整段为空。
//  24. 阻尼必须作用在质心速度上（2026-12-21）。关节阻尼只改 w 不改原点速度 v，等于把
//      ω × 质心偏移凭空灌进线动量（单脚站立 4 秒水平动量涨到 12 kg·m/s、质心漂 0.6m）；
//      整体阻尼直接把 v、w 分别缩放也会改变质心速度。改完角速度要把 v 换算回原点速度。
//  25. 摩擦锥的预算单位是冲量（2026-12-21）。速度级法向冲量与 `lastNormal`（位置级 μ/h）
//      都是每子步冲量，单位是 N·s；切向锥面比较不能把切向冲量再除 h 当成力去和冲量比
//      （会缩 960 倍，静摩擦几乎撑不住）。垫的半径改用同组全部接触点的几何均方根散布算，
//      平脚掌载荷集中在一两个球上时按载荷加权会把半径压到最小、偏航预算缩水；落地脚掌的
//      摩擦作用点取几何接触斑中心，不跟着压力中心每子步跑（否则双脚站立出现几毫米摆动）。
//  26. 位置级摩擦投影要同时投影偏航角（2026-12-21）。速度级的偏航摩擦只清角速度，位置级
//      锚点/接触解算会在 tele 里把脚绕竖轴慢慢拧走，速度级看不见这份转角；单脚站立 4 秒
//      脚偏航 150°、脚心绕接触点走 18cm。偏航投影用单独阈值 2e-4（垫边弧长），平移仍用
//      3e-5；两者共用同一份锥面预算。
//  27. 主动集要按接触数给足轮数（2026-12-21）。速度级与位置级固定 5 轮时，单脚支撑/迈步
//      帧要依次剔除 4 到 5 批受拉接触，超过轮数后整轮约束与驱动都不施加（骨盆自由落体，
//      连续 walk 从第 230 帧塌下去）。上限改为 MAX_ROUNDS + 1 + contactCount + rowCount。

import * as THREE from 'three'
import { decomposeSwingTwist, jointComfort, maxSwingForDir } from '../anatomy.ts'
import { signedAngleAbout } from '../anatomy/frames.ts'
import type { EngineBodySpec, EngineJointSpec, EngineModel } from './model.ts'

const WORLD_AXES = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]
const IDENTITY = new THREE.Quaternion()
const DEG = Math.PI / 180

/**
 * 单轮每个限位行的最大挪动角（弧度）。限位行的位置修正不产速度，挪多了会把邻关节的锚点
 * 拽出去一大截，邻关节的位置修正再折算成速度就是一次凭空加速。挪动分摊到几个子步里，
 * 速度由速度级求解一次去干净。
 */
const MAX_TELEPORT = 0.002
/**
 * 单轮每个锚点的最大修正量（米）。只是防爆兜底：正常运动里锚点每子步的修正量是
 * ω·h·力臂（大腿 10rad/s 甩动时约 4mm），封得太紧会把合法运动当成违例，关节直接脱开。
 */
const MAX_ANCHOR_STEP = 0.03
/** 违反量低于它就不算激活（弧度）。 */
const LIMIT_TOL = 1e-6
/** 速度级判定「已在限位上」的带宽（弧度）：违反量大于 −VEL_TOL 的单边行才参与。 */
const VEL_TOL = 1e-6
/** 每个子步的主动集轮数上限。 */
const MAX_ROUNDS = 3
/** 线速度 / 角速度安全上限（米每秒 / 弧度每秒）。正常人体运动碰不到，是数值兜底。 */
const V_MAX = 25
const W_MAX = 80

const _q = new THREE.Quaternion()
const _q2 = new THREE.Quaternion()
const _dq = new THREE.Quaternion()
const _v1 = new THREE.Vector3()
const _v2 = new THREE.Vector3()
const _v3 = new THREE.Vector3()
const _v4 = new THREE.Vector3()
const _v5 = new THREE.Vector3()
const _v6 = new THREE.Vector3()
const _v7 = new THREE.Vector3()
const _v8 = new THREE.Vector3()
const _v9 = new THREE.Vector3()
const _t1 = new THREE.Vector3()
const _t2 = new THREE.Vector3()
const _t3 = new THREE.Vector3()
const _t3b = new THREE.Vector3()
const _t4 = new THREE.Vector3()
const _padCenter = new THREE.Vector3()
const _p1 = new THREE.Vector3()
const _p2 = new THREE.Vector3()
const _p3 = new THREE.Vector3()
const _n1 = new THREE.Vector3()
const _ca = new THREE.Vector3()
const _cb = new THREE.Vector3()
const _c = new THREE.Vector3()
const _gx = new THREE.Vector3()
const _gy = new THREE.Vector3()
const _gz = new THREE.Vector3()
const _l = new THREE.Vector3()
const _rhs = new THREE.Vector3()
const _a3 = new THREE.Matrix3()
const _qH = new THREE.Quaternion()
const _qRel = new THREE.Quaternion()
const _qDelta = new THREE.Quaternion()
const _h1 = new THREE.Vector3()
const _h2 = new THREE.Vector3()
const _rv = new THREE.Vector3()

/** 四元数 → 旋转向量（轴 × 角，角落在 (−π, π]）。 */
export function rotationVector(q: THREE.Quaternion, out = new THREE.Vector3()): THREE.Vector3 {
  const w = q.w < 0 ? -1 : 1
  const s = Math.sqrt(Math.max(0, 1 - q.w * q.w))
  if (s < 1e-9) return out.set(2 * w * q.x, 2 * w * q.y, 2 * w * q.z)
  const k = (2 * Math.atan2(s, w * q.w)) / s
  return out.set(k * q.x, k * q.y, k * q.z)
}

export class EngineBody {
  /** 原点位置（世界系）。 */
  readonly x = new THREE.Vector3()
  /** 相对绑定姿态的旋转（世界系）。 */
  readonly d = new THREE.Quaternion()
  readonly v = new THREE.Vector3()
  readonly w = new THREE.Vector3()
  readonly xPrev = new THREE.Vector3()
  readonly dPrev = new THREE.Quaternion()
  /** 本子步里「进速度的那一份」累计给这个体段的转角（旋转向量）。 */
  readonly dw = new THREE.Vector3()
  /** 本子步里「只挪位置」那一份（限位行、锚点与接触的残余间隙）累计给质心的线位移。 */
  readonly tele = new THREE.Vector3()
  /** 局部系逆惯量张量。 */
  readonly invInertiaLocal = new THREE.Matrix3()
  /** 局部系惯量张量（陀螺项用）。 */
  readonly inertiaLocal = new THREE.Matrix3()
  pinned = false

  constructor(readonly spec: EngineBodySpec) {
    this.x.copy(spec.origin)
    const f = new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(spec.frame))
    const diag = new THREE.Matrix3().set(
      1 / spec.principal.x, 0, 0,
      0, 1 / spec.principal.y, 0,
      0, 0, 1 / spec.principal.z,
    )
    const ft = f.clone().transpose()
    this.invInertiaLocal.copy(f).multiply(diag).multiply(ft)
    this.inertiaLocal.copy(f).multiply(diag.clone().invert()).multiply(ft)
  }

  get invMass(): number {
    return this.pinned ? 0 : this.spec.invMass
  }

  /** 世界系逆惯量作用在向量上：I⁻¹·v（钉住的刚体返回 0）。 */
  applyInvInertia(v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    if (this.pinned) return out.set(0, 0, 0)
    return out.copy(v).applyQuaternion(_q.copy(this.d).invert()).applyMatrix3(this.invInertiaLocal).applyQuaternion(this.d)
  }

  /** 世界系惯量作用在向量上：I·v（钉住的刚体返回 0）。 */
  applyInertia(v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    if (this.pinned) return out.set(0, 0, 0)
    return out.copy(v).applyQuaternion(_q.copy(this.d).invert()).applyMatrix3(this.inertiaLocal).applyQuaternion(this.d)
  }

  /** 沿单位轴 n 的角逆惯量 n·I⁻¹·n。 */
  angularInvMass(n: THREE.Vector3): number {
    if (this.pinned) return 0
    return n.dot(this.applyInvInertia(n, _v4))
  }

  /** 质心（世界系）。 */
  com(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.spec.com).applyQuaternion(this.d).add(this.x)
  }
}

export interface EngineJoint {
  spec: EngineJointSpec
  parent: EngineBody
  child: EngineBody
}

/** 关节读数（测试与诊断用）。 */
export interface JointReading {
  /** 锚点间距（米）。 */
  gap: number
  /** 铰链角（弧度，以绑定姿态为零，绕铰链轴正转 = 屈曲）；非铰链关节恒为 0。 */
  hinge: number
  /** 铰链轴错位角（弧度）；非铰链关节恒为 0。 */
  hingeOff: number
  /** 摆角（弧度）。 */
  swing: number
  /** 扭转角（弧度）。 */
  twist: number
  /** 摆动限位利用率（0~1）。 */
  swingUtil: number
  /** 扭转限位利用率（0~1）。 */
  twistUtil: number
}

/** 刚体的质心相对原点的偏移（世界系）。 */
/** 垂直于 n 的一组切向基（t1 × t2 = n）。 */
function tangentBasis(n: THREE.Vector3, t1: THREE.Vector3, t2: THREE.Vector3): void {
  if (Math.abs(n.x) < 0.9) t1.set(1, 0, 0)
  else t1.set(0, 0, 1)
  t1.addScaledVector(n, -t1.dot(n)).normalize()
  t2.crossVectors(n, t1)
}

function comOffset(b: EngineBody, out: THREE.Vector3): THREE.Vector3 {
  return out.copy(b.spec.com).applyQuaternion(b.d)
}

/** 刚体质心的世界系位置。接触点的力臂要从它量起（相对原点的偏移不等于质心位置）。 */
function worldCom(b: EngineBody, out: THREE.Vector3): THREE.Vector3 {
  return out.copy(b.spec.com).applyQuaternion(b.d).add(b.x)
}

/**
 * 绕质心转一个刚体：朝向左乘旋转向量 theta，原点跟着挪，质心不动。
 *
 * 约束修正必须绕质心转（修正量是纯力偶，不改线动量）。早先绕原点转，结果每次角限位
 * 修正都给体段一个 Δθ × 质心偏移 的线速度，角修正越大灌进去的动量越多，膝撞上限位
 * 后 10 个子步内角速度翻到 900rad/s。
 */
function rotate(b: EngineBody, theta: THREE.Vector3): void {
  if (b.pinned) return
  const angle = theta.length()
  if (angle < 1e-14) return
  const before = comOffset(b, _c)
  b.d.premultiply(_dq.setFromAxisAngle(theta.divideScalar(angle), angle)).normalize()
  b.x.add(before).sub(comOffset(b, _c))
}

/**
 * 陀螺项 ω × Iω 的隐式积分（一步牛顿，Catto 2015 / Müller 2016）。
 *
 * 自由刚体的角动量 L = Iω 守恒，所以 ω 在世界系里并不恒定（对称陀螺进动、网球拍翻转）。
 * 不积分这一项时 L 的方向跟着刚体转，等价于凭空多一个力矩 −ω × Iω，快转的轻体段上
 * 它比关节冲量大一个量级。隐式一步对任意 ω·h 无条件稳定，代价是轻微耗散。
 *
 * 解 I·ω' + h·(ω' × L) = I·ω（I、L 取子步末的世界系值）：A = I + h·skew(L)，
 * A·δ = h·(ω × L)，ω' = ω + δ。
 */
function gyroscopic(b: EngineBody, h: number): void {
  if (b.pinned || b.w.lengthSq() < 1e-18) return
  _l.copy(b.applyInertia(b.w, _rhs))
  _rhs.crossVectors(b.w, _l).multiplyScalar(h)
  _gx.copy(b.applyInertia(WORLD_AXES[0]!, _gx)).addScaledVector(_gy.crossVectors(_l, WORLD_AXES[0]!), h)
  _gy.copy(b.applyInertia(WORLD_AXES[1]!, _gy)).addScaledVector(_gz.crossVectors(_l, WORLD_AXES[1]!), h)
  _gz.copy(b.applyInertia(WORLD_AXES[2]!, _gz)).addScaledVector(_l.crossVectors(_l, WORLD_AXES[2]!), h)
  // Matrix3.set 按行填：A 的第 i 列 = I·e_i + h·(L × e_i)
  _a3.set(_gx.x, _gy.x, _gz.x, _gx.y, _gy.y, _gz.y, _gx.z, _gy.z, _gz.z).invert()
  _rhs.applyMatrix3(_a3)
  b.w.add(_rhs)
  // 陀螺项是绕质心的力矩，质心速度不该变。状态量存的是原点速度 v，质心速度是 v + ω × c，
  // 所以 ω 变了 δ 之后原点速度要跟着减 δ × c。不减的话每个子步凭空多出一个冲量 m·δ×c，
  // 对质心做功 m·v_com·(δ×c)，折算成每秒 O(1)：实测三段臂 ω=6 时 0.2 秒涨 9%，
  // 与步长无关（16 与 1024 子步读数各自收敛）。
  b.v.sub(_rhs.cross(comOffset(b, _c)))
}

export function readJoint(j: EngineJoint): JointReading {
  const p = j.parent
  const c = j.child
  const spec = j.spec
  const rp = new THREE.Vector3().copy(spec.anchorParent).applyQuaternion(p.d)
  const rc = new THREE.Vector3().copy(spec.anchorChild).applyQuaternion(c.d)
  const gap = c.x.clone().add(rc).sub(p.x).sub(rp).length()
  const qRel = p.d.clone().invert().multiply(c.d)
  const { swing, twistAngle } = decomposeSwingTwist(qRel, spec.childAxis)
  const comfort = spec.anatomy === null ? { swingUtil: 0, twistUtil: 0 } : jointComfort(qRel, spec.childAxis, spec.anatomy)
  let hinge = 0
  let hingeOff = 0
  if (spec.hingeAxis !== null && spec.hingeRange !== null) {
    hinge = signedAngleAbout(spec.parentDir, spec.childAxis.clone().applyQuaternion(qRel), spec.hingeAxis)
    const ap = spec.hingeAxis.clone().applyQuaternion(p.d)
    const ac = spec.hingeAxis.clone().applyQuaternion(c.d)
    hingeOff = Math.atan2(ap.clone().cross(ac).length(), ap.dot(ac))
  }
  return {
    gap,
    hinge,
    hingeOff,
    swing: swing.angleTo(IDENTITY),
    twist: twistAngle,
    swingUtil: comfort.swingUtil,
    twistUtil: comfort.twistUtil,
  }
}

/**
 * 每个子步最多同时进系统的接触数（按间隙取最深的这么多个）。每个接触只有一条法向行；同一对
 * 体段之间、法线相近的受压接触在 buildPads 里合成一块摩擦垫：静摩擦行在 stickOn 时进主解，
 * 出锥的垫撤掉静摩擦行后改由 applyFriction 按锥面施加动摩擦。
 */
const MAX_CONTACTS = 48

const ROW_ANCHOR = 0
const ROW_LIMIT = 1
const ROW_CONTACT = 2
const ROW_DRIVE = 3

/** 接触检测余量（米）：间隙小于它就是接触候选（速度级靠它做预测接触）。 */
const CONTACT_MARGIN = 0.004
/**
 * 位置级主动闸门的激活余量（米）：间隙小于它的接触才进位置级系统，正间隙超过 1mm 的接触只留
 * 在候选池里。此前把 4mm 带宽内全部候选都当等式闸门送进求解，正间隙行几乎必然解出受拉再被
 * dropPulled 整批撤掉，每子步白跑 1 到 2 次稠密 Cholesky；实测站立拖动单帧约 220 次 assemble，
 * 其中约 126 次是这种闸门空转。1mm 仍覆盖限位 / 锚点单子步能把体段推进的 0.3 到 0.6mm，
 * 收尾 detectContacts 再兜住残余穿透；PERF_STRICT 交互拖动从 16.6 到 17.8ms 降到 13.8 到 15.3ms。
 */
const GATE_MARGIN = 0.001
/** 单轮每个接触的最大推出量（米）。 */
const MAX_PUSH = 0.004
/** 接触斑的最小半径（米）：单个采样点也有这么大一块接触面，偏航摩擦的力臂不至于为零。 */
const MIN_PATCH_RADIUS = 0.012
/** 位置级摩擦投影只处理每子步切向慢爬不超过它的垫（米，约 3cm/s）。 */
const POSITION_FRICTION_STEP = 3e-5
/** 位置级偏航投影的慢爬阈值（垫边缘的等效弧长，米）：脚掌绕竖轴的棘轮位移比纯平移大一个量级。 */
const POSITION_YAW_STEP = 2e-4
/** 后置摩擦每个子步的扫掠遍数（带预算夹取）。 */
const FRICTION_SWEEPS = 1
/** 静摩擦行的刚度（无量纲）：对角元加「等效逆质量 / 它」，一步停住之后只剩 1/(1+它) 的切向速度。 */
const STICK_GAIN = 1e4

/** 静态碰撞体（世界系）。引擎自带的解析形状，间隙与法线都是闭式。 */
export type StaticCollider =
  | { kind: 'plane'; point: THREE.Vector3; normal: THREE.Vector3 }
  | { kind: 'box'; center: THREE.Vector3; half: THREE.Vector3; yaw: number }
  | { kind: 'cylinder'; center: THREE.Vector3; radius: number; halfHeight: number }

/**
 * 点到静态碰撞体的带符号距离（外正内负），外法线写进 outNormal。
 * 盒支持绕 y 轴偏航；圆柱的轴是 y。
 */
export function staticDistance(c: StaticCollider, p: THREE.Vector3, outNormal: THREE.Vector3): number {
  if (c.kind === 'plane') {
    outNormal.copy(c.normal).normalize()
    return _v1.subVectors(p, c.point).dot(outNormal)
  }
  const dx = p.x - c.center.x
  const dy = p.y - c.center.y
  const dz = p.z - c.center.z
  if (c.kind === 'box') {
    const cs = Math.cos(c.yaw)
    const sn = Math.sin(c.yaw)
    // 世界 → 盒局部（绕 y 转 −yaw），再按半轴缩成「到各面的距离」
    const lx = cs * dx - sn * dz
    const lz = sn * dx + cs * dz
    const qx = Math.abs(lx) - c.half.x
    const qy = Math.abs(dy) - c.half.y
    const qz = Math.abs(lz) - c.half.z
    let nx = 0
    let ny = 0
    let nz = 0
    let d: number
    if (qx > 0 || qy > 0 || qz > 0) {
      const ox = Math.max(qx, 0)
      const oy = Math.max(qy, 0)
      const oz = Math.max(qz, 0)
      d = Math.sqrt(ox * ox + oy * oy + oz * oz)
      nx = (Math.sign(lx) * ox) / d
      ny = (Math.sign(dy) * oy) / d
      nz = (Math.sign(lz) * oz) / d
    } else if (qx >= qy && qx >= qz) {
      // 在盒内：朝最近的那个面推出。最近的面在坐标的哪一侧（点在上半部，最近的顶面就在 +y），就往哪一侧推
      nx = Math.sign(lx) || 1
      d = qx
    } else if (qy >= qz) {
      ny = Math.sign(dy) || 1
      d = qy
    } else {
      nz = Math.sign(lz) || 1
      d = qz
    }
    // 盒局部 → 世界（绕 y 转 +yaw）
    outNormal.set(cs * nx + sn * nz, ny, -sn * nx + cs * nz)
    return d
  }
  const rad = Math.hypot(dx, dz)
  const qr = rad - c.radius
  const qa = Math.abs(dy) - c.halfHeight
  const ux = rad > 1e-12 ? dx / rad : 1
  const uz = rad > 1e-12 ? dz / rad : 0
  if (qr > 0 && qa > 0) {
    const d = Math.hypot(qr, qa)
    outNormal.set((ux * qr) / d, ((Math.sign(dy) || 1) * qa) / d, (uz * qr) / d)
    return d
  }
  if (qr > qa) {
    outNormal.set(ux, 0, uz)
    return qr
  }
  // 在半径以内：端面之外（qa > 0）法线朝外；在圆柱内部（qa ≤ 0）朝最近的端面推，方向同样是 sign(dy)
  outNormal.set(0, Math.sign(dy) || 1, 0)
  return qa
}

/** 一个接触：一条法向行；摩擦在法向解完之后按锥夹着施加。 */
interface Contact {
  a: EngineBody
  /** 负侧；null 表示静态世界。 */
  b: EngineBody | null
  /** 接触点（世界系）：A 的球面沿法线贴到 B 的那一点。 */
  point: THREE.Vector3
  /** 法线：从 B 指向 A（把 A 推离 B）。 */
  n: THREE.Vector3
  /** 带符号间隙（米，负 = 穿透）。 */
  gap: number
  /** 接触键（本子步内停用用）。 */
  key: number
  /** 法向行在接触行池里的下标。 */
  normal: number
  /** 本轮是否进系统。 */
  active: boolean
}

/**
 * 摩擦垫：同一体段对（与同一个伙伴）之间、法线相近的全部受压接触合成一块，按法向冲量加权算出
 * 垫心、法线与等效半径。
 *
 * 为什么不逐接触点夹取：脚的三个接触点里脚跟扛了大半的法向力，逐点查锥面时受力小的点先出锥，
 * 脚只剩一个点能撑，绕着它转（实测站立时双脚以 4.5cm/s 向外滑）。刚体上多点切向约束是冗余的，
 * 分配不唯一，逐点锥面会把本来够用的摩擦判成不够。合成一块后锥面只有一条：切向合力 ≤ μ × 法向
 * 力合计，偏航力矩 ≤ μ × 法向力合计 × 垫半径。
 */
interface FrictionPad {
  a: EngineBody
  b: EngineBody | null
  /** 垫心（世界系，按法向冲量加权）。 */
  point: THREE.Vector3
  /** 垫心这个物质点在本子步起点的位置（位置反馈用）。 */
  start: THREE.Vector3
  /** 法线（按法向冲量加权后归一）。 */
  normal: THREE.Vector3
  /** 法向冲量合计（速度级法向解的结果）。 */
  load: number
  /** 垫的等效半径（接触点到垫心的均方根距离，不小于接触斑半径）：偏航摩擦的力臂。 */
  radius: number
  /** 静摩擦行：垫心两条切向行 + 绕法线的偏航行（纯力矩行）。 */
  t1: Row
  t2: Row
  yaw: Row
  /** 本子步切向行出锥（停用）/ 偏航行出锥（停用）。 */
  slide: boolean
  spin: boolean
  /** 后置摩擦已施加的切向冲量大小（扫掠之间累加，总量不超过锥面）。 */
  spentT: number
  /** 后置摩擦已施加的偏航力矩冲量大小。 */
  spentY: number
}

function makeContact(i: number): Contact {
  return {
    a: null as unknown as EngineBody,
    b: null,
    point: new THREE.Vector3(),
    n: new THREE.Vector3(),
    gap: 0,
    key: 0,
    normal: i,
    active: false,
  }
}

function copyContact(dst: Contact, src: Contact): void {
  dst.a = src.a
  dst.b = src.b
  dst.point.copy(src.point)
  dst.n.copy(src.n)
  dst.gap = src.gap
  dst.key = src.key
  dst.active = src.active
}

/**
 * 线性系统里的一行。约束量是 A 上一点沿 n 的位移减去 B 上一点沿 n 的位移（纯力矩行是
 * 相对转角沿 n）。未知量 μ 是作用在 A 上的冲量（B 上取反）。
 *
 * 体段 b 对冲量的响应：δx_b = t·μ·n/m_b（线性行），δθ_b = t·μ·I_b⁻¹·u_b。
 * G[f][e] = Σ_{共用体段 b} t_fb·t_eb·[ 线性行两两相乘时 (n_f·n_e)/m_b + u_fb·I_b⁻¹·u_eb ]。
 * 锚点行（n = 三个坐标轴，u = 锚点 − 质心 × n）、限位行（纯力矩，u = n）、接触法向行与
 * 摩擦行（n = 接触法线 / 切向，u = 接触点 − 质心 × n）都是这一种行。
 *
 * 为什么不用「沿连线方向各投一次」的 Gauss-Seidel：那种写法每个关节只管间隙方向，
 * 而修正量是绕质心的转动，会把锚点沿切向带偏，偏差 = 间隙 × (I⁻¹r² / w)。手这类
 * 小惯量体段上这个比例接近 0.8，一轮投影后残留间隙和投影前一样大；残留间隙在下一
 * 子步被「拉回」时约束力做正功，机械能按 ½g²/(w·h²) 每子步上涨（实测单个子步 +2J，
 * 迭代 4 轮到 64 轮读数完全一样）。把约束写成三个分量后就是真正的牛顿步。
 */
interface Row {
  /** ROW_ANCHOR / ROW_LIMIT / ROW_CONTACT / ROW_DRIVE。 */
  kind: number
  /** 在线性系统里的下标；本轮没进系统为 -1。 */
  index: number
  a: EngineBody
  /** 负侧；null 表示静态世界（地面、外部碰撞体）。 */
  b: EngineBody | null
  /** 约束方向（世界系单位向量）。 */
  n: THREE.Vector3
  /** A / B 两侧的角向力臂：线性行是 (接触点 − 质心) × n，纯力矩行就是 n。 */
  ua: THREE.Vector3
  ub: THREE.Vector3
  /** 线性行有平动项；纯力矩行没有。 */
  lin: boolean
  /** 限位行：关节下标 / 行类别 / 是否单边 / 违反量（弧度）。 */
  joint: number
  limitKind: number
  unilateral: boolean
  violation: number
  /** 接触行：所属接触的编号；其余为 -1。 */
  contact: number
  /** 接触行的右端：位置级是推出量，速度级是要消掉的逼近速度。 */
  rate: number
  /** 限位行：本轮不参与（速度级里单边行没有逼近速度时置位）。 */
  skip: boolean
  /** 接触行：带符号间隙（米）。 */
  gap: number
  /** 接触行：接触键。 */
  key: number
  /** 驱动行与静摩擦行的柔度项（驱动 1 / (h·(kd + h·kp))，静摩擦 等效逆质量 / STICK_GAIN）。 */
  soft: number
}

function makeRow(): Row {
  return {
    kind: 0,
    index: -1,
    a: null as unknown as EngineBody,
    b: null,
    n: new THREE.Vector3(),
    ua: new THREE.Vector3(),
    ub: new THREE.Vector3(),
    lin: false,
    joint: -1,
    limitKind: 0,
    unilateral: false,
    violation: 0,
    contact: -1,
    rate: 0,
    skip: false,
    gap: 0,
    key: 0,
    soft: 0,
  }
}

/** 每个关节的行类别数。 */
const KINDS = 4

/**
 * 关节驱动（速度级的隐式 PD）：把子体段相对父体段的旋转拉向目标。
 *
 * 关节目标只进速度级。位置级若把驱动当「只挪位置」的修正，位移不产速度，摩擦就管不到它：
 * 人偶在 35° 斜面上会被驱动硬拽在原地，斜面站不住这件事就不是物理得出的。
 */
export interface JointDrive {
  /** 目标相对旋转（子相对父，父体段局部系）。 */
  target: THREE.Quaternion
  /** 刚度（N·m/rad）。 */
  kp: number
  /** 阻尼（N·m·s/rad）。 */
  kd: number
  /**
   * 意图柔度（rad/(N·m)，默认 0）：与 kp 串成一顺柔度，等效刚度 = 1 / (1/kp + compliance)，
   * kd 按同一比例缩放以保持阻尼比。越大越让位：意图与接触 / 限位冲突时，输出力矩越小、越早
   * 停手；0 = 只按 kp / kd 的隐式 PD。
   */
  compliance?: number
  /** 输出力矩上限（N·m，默认 Infinity）：驱动冲量每子步的合力矩不超过它（主动器饱和）。 */
  maxTorque?: number
}

/** 骨盆朝向驱动（世界系目标朝向 + PD）。 */
export interface RootOrientationDrive {
  /** 目标朝向（相对绑定姿态的世界旋转，缺省单位阵）。 */
  target: THREE.Quaternion
  /** 刚度（N·m/rad）。 */
  kp: number
  /** 阻尼（N·m·s/rad）。 */
  kd: number
  /** 意图柔度（rad/(N·m)，默认 0）。 */
  compliance?: number
  /** 输出力矩上限（N·m，默认 Infinity）。 */
  maxTorque?: number
}

/** 根驱动：骨盆质心的目标位置（世界系）与可选的骨盆朝向目标。 */
export interface RootDrive {
  /** 骨盆质心的目标位置（世界系）。 */
  target: THREE.Vector3
  /** 刚度（N/m，骨盆与全部支撑体段之间的总刚度，按支撑体段数平分）。 */
  kp: number
  /** 阻尼（N·s/m）。 */
  kd: number
  /** 意图柔度（m/N，默认 0）：等效刚度 = 1 / (1/kp + compliance)，kd 按同一比例缩放。 */
  compliance?: number
  /** 总输出力上限（N，默认 Infinity），按支撑体段数平分到各对力上。 */
  maxForce?: number
  /**
   * 承受反作用力的支撑体段名（脚、臀、手）。
   *
   * 根驱动不是把骨盆挂在天上的弹簧，而是骨盆与支撑体段之间的一对内力（虚拟模型控制）：骨盆
   * 得多少力，支撑体段就反向得多少。支撑体段压在地上，这内力靠接触与摩擦传到地面；摩擦不够
   * 脚就滑，脚下没地人就会掉下去。support 为空时不建根驱动（没有可以反推的东西）。
   */
  support: readonly string[]
  /**
   * 世界锚定（默认 false）：true 时根驱动不再向 support 反推，而是直接作用于骨盆的外力/外力矩
   * （姿态跟踪的「虚拟悬挂」）。用于 `balance` 关闭的静态姿势意图，保持骨盆在意图位姿上；
   * 平衡模式（站立 / 斜面 / 推一把）仍走 support 内力对，站不站得住由接触与摩擦决定。
   */
  world?: boolean
  /** 骨盆朝向意图（可选）：世界系 PD；world=true 时直接作用骨盆，否则与支撑体段成力偶。 */
  orientation?: RootOrientationDrive
}

/** 支撑脚水平锚定：给指定体段质心施加世界系 x/z 位置 PD 驱动（只锁水平，竖直仍由接触决定）。 */
export interface BodyAnchor {
  body: string
  target: THREE.Vector3
  kp: number
  kd: number
}

/**
 * 约束系统里的一条驱动：关节驱动 3 条行（误差旋转的三个分量），根驱动 3 条行（位置误差的三个
 * 分量），支撑脚水平锚定 2 条行（x / z），舒适度场每条 1 条行（一条绕摆动恢复轴的纯力偶行，
 * 或一条绕骨轴的扭转恢复行）。
 */
interface DriveEntry {
  /** 驱动类别：joint 关节意图、root 根意图、rootOrient 骨盆朝向意图、comfort 舒适度场。 */
  mode: 'joint' | 'root' | 'rootOrient' | 'comfort'
  /** 舒适度行：摆动恢复或扭转恢复。用户驱动没有这一项。 */
  slot: 'swing' | 'twist' | null
  /** 关节下标；根驱动为 -1。 */
  joint: number
  /** 关节驱动：子体段；根驱动：骨盆。 */
  body: EngineBody
  /** 关节驱动：父体段；根驱动：支撑体段。 */
  other: EngineBody | null
  target: THREE.Quaternion | THREE.Vector3 | null
  kp: number
  kd: number
  /** 意图柔度（见 JointDrive.compliance / RootDrive.compliance）。 */
  compliance: number
  /** 输出上限（关节是力矩 N·m，根驱动是力 N；Infinity = 不限）。 */
  maxLoad: number
  /** 本子步是否已经因超限而饱和（饱和后撤掉驱动的行，改施加恒定的上限冲量）。 */
  saturated: boolean
  /** 最近一个子步施加的冲量折算成力矩 / 力（诊断用）。 */
  lastLoad: number
  rows: Row[]
}

/** 舒适度场（009 的舒适度进求解）：关节限位利用率超过 start 后，加一个朝限位内侧的软恢复力矩。 */
export interface ComfortField {
  /** 舒适区起点（限位利用率 0..1，常见 0.85）。 */
  start: number
  /** 恢复刚度（N·m/rad）；阻尼按关节临界阻尼给。 */
  kp: number
}

/**
 * 约束系统：全部关节锚点（每关节 3 个分量）+ 激活的角限位行，一次直接求解。
 * 记号与 G 的组装见 Row。G 对称正定，Cholesky 分解。
 */
class ConstraintSystem {
  readonly n: number
  private readonly bodyCount: number
  private readonly cap: number
  private readonly a: Float64Array
  private readonly l: Float64Array
  private readonly rhs: Float64Array
  private readonly mu: Float64Array
  /** 位置级整体解里的锚点冲量（含对限位行的响应）。 */
  private readonly muA: Float64Array
  /** 其中「只对预测间隙的响应」的一份（进速度）；muA − mu0 是对限位行的跟随（只挪位置）。 */
  private readonly mu0: Float64Array
  /** 位置级整体解里的接触冲量（含限位行挪出来的穿透要补的那部分）；muFull − mu0 只挪位置。 */
  private readonly muFull: Float64Array
  /** 锚点行：每关节 3 条（x / y / z 三个分量），下标固定为 关节下标 × 3 + 分量。 */
  private readonly anchorRows: Row[]
  /** 限位行池：每轮按需填，rowCount 是本轮评估出的条数。 */
  readonly limitRows: Row[]
  /** 接触行池：每个接触一条法向行。 */
  readonly contactRows: Row[]
  /** 摩擦垫池：每个体段对一块，上限 MAX_CONTACTS 块。 */
  readonly pads: FrictionPad[]
  /** 本子步的摩擦垫数。 */
  private padCount = 0
  /** 本轮进系统的静摩擦行数。 */
  private stickActive = 0
  /** 主解里是否带静摩擦行（位置级后置的摩擦投影与速度级主解都带）。 */
  private stickOn = false
  /** 静摩擦行里是否含偏航行（只有速度级主解带）。 */
  private stickYaw = true
  /** 位置级每子步累计的各接触法向冲量（按接触键）：垫的载荷与锥面预算从它来。 */
  private readonly posLoad = new Map<number, number>()
  /** 各接触最近的法向载荷（按接触键）：垫按它加权建出来。 */
  private readonly lastNormal = new Map<number, number>()
  /** 各接触上次速度级法向解给的法向冲量（按接触键）：位置级摩擦锥的预算按它算。 */
  private readonly lastVelLoad = new Map<number, number>()
  /** 本子步 detectContacts 见过的全部接触键（位置级多轮会 ban 接触、截断 contactCount，按它维护载荷表）。 */
  private readonly seenContacts = new Set<number>()
  /** 速度级法向解里各接触的法向冲量（下标 = 接触序号）。 */
  private readonly normalImpulse = new Float64Array(MAX_CONTACTS)
  /** 最近一次摩擦后切向没出锥（静摩擦）的垫数（诊断用）。 */
  stickCount = 0
  /** 接触池：detectContacts 按间隙升序填前 MAX_CONTACTS 个，contactCount 是本轮条数。 */
  readonly contacts: Contact[]
  /** 不做自碰撞的体段对：adjacent[a * bodyCount + b] = 1（关节直连，或绑定姿态下就重叠）。 */
  private readonly adjacent: Uint8Array
  /** 本子步内被停用的接触键。 */
  private readonly bannedContacts: number[] = []
  /** 用户意图的驱动条目（setDrives 写入，不随子步变化）。 */
  private baseDrives: DriveEntry[] = []
  /** 本子步进求解的驱动（baseDrives + 活跃的舒适度行）。 */
  private drives: DriveEntry[] = []
  /** 舒适度行池：每个有解剖限位的关节两条（摆动、扭转），构造时预分配。 */
  private readonly comfortPool: DriveEntry[] = []
  /** 舒适度场；null = 关闭（默认，不改变已有门禁的行为）。 */
  comfort: ComfortField | null = null
  /** 本轮进系统的驱动行数。 */
  private driveActive = 0
  /** 本轮是否带驱动行（位置级不带）。 */
  private driveOn = false
  /** 每轮重建：每体段关联的行下标 / 符号 / 角向力臂（每行 3 个数），按下标升序。 */
  private readonly incRow: number[][]
  private readonly incT: number[][]
  private readonly incU: number[][]
  /** 行下标 → 行对象（每轮随关联表一起填）。 */
  private readonly rowAt: Row[]
  /** 施加冲量用的累加器：每体段 6 个数（线性 3 + 角向 3），keep 进速度，tele 只挪位置。 */
  private readonly accKeep: Float64Array
  private readonly accTele: Float64Array
  /** 本子步里「进速度的那一份」已经消掉的那部分锚点间隙（3 / 关节，跨轮累计）。 */
  private readonly anchorKeep: Float64Array
  /** 本次求解里因线性相关被丢掉的行（按系统下标）。 */
  private readonly dropped: Uint8Array
  /** 本轮「进速度的那一份」给各体段质心的线位移与转角（记账用）。 */
  private readonly dxc: Float64Array
  private readonly dth: Float64Array
  /** I⁻¹·u 的暂存（按关联表里的位置存）。 */
  private readonly w: Float64Array
  private readonly gap: Float64Array
  /** 本子步内被停用的行：bans[关节下标 * KINDS + 类别] = 1。 */
  private readonly bans: Uint8Array
  /** 本子步位置级挪动过的单边行：touched[关节下标 * KINDS + 类别] = 1（速度级把它当「在限位上」）。 */
  private readonly touched: Uint8Array
  rowCount = 0
  /** 本轮检测到的接触数。 */
  contactCount = 0
  /** 本轮进系统的接触行数。 */
  contactActive = 0
  /** 本子步长（秒）：速度级算「间隙允许的逼近速度」用。 */
  h = 1 / 960
  /** 库仑摩擦系数。 */
  friction = 0.6
  /** 是否检测体段之间的自碰撞。 */
  selfCollision = true
  /** 位置级检测到的最大穿深（米，预测位置下的，未修正）：Engine.step 读走后会清零。 */
  maxPenetration = 0
  private maxGap = 0
  /** 整体解与「进速度的那一份」右端的最大差（米）；两者完全一样时第二次求解可以省掉。 */
  private splitMax = 0
  /** 线性求解失败（矩阵不正定）的累计次数；正常恒为 0。 */
  failures = 0
  /** 主动集轮数累计（诊断用）。 */
  rounds = 0

  constructor(
    private readonly bodies: readonly EngineBody[],
    private readonly joints: readonly EngineJoint[],
    private readonly colliders: readonly StaticCollider[],
  ) {
    this.n = joints.length
    this.bodyCount = bodies.length
    this.adjacent = new Uint8Array(this.bodyCount * this.bodyCount)
    const exclude = (a: number, b: number): void => {
      this.adjacent[a * this.bodyCount + b] = 1
      this.adjacent[b * this.bodyCount + a] = 1
    }
    for (const j of joints) exclude(j.parent.spec.index, j.child.spec.index)
    // 绑定姿态下采样球就已经重叠的体段对（髋根的大腿对腹部这类）也不做自碰撞：它们本来
    // 就贴在一起，交给关节限位管；不排除的话一开场就有一堆常驻穿透要推。
    for (let a = 0; a < this.bodyCount; a++) {
      for (let b = a + 1; b < this.bodyCount; b++) {
        if (this.adjacent[a * this.bodyCount + b] === 1) continue
        const sa = bodies[a]!.spec.spheres
        const sb = bodies[b]!.spec.spheres
        let overlap = false
        for (const pa of sa) {
          for (const pb of sb) {
            _p1.copy(pa.center).add(bodies[a]!.spec.origin)
            _p3.copy(pb.center).add(bodies[b]!.spec.origin)
            if (_p1.distanceTo(_p3) < pa.radius + pb.radius) overlap = true
          }
        }
        if (overlap) exclude(a, b)
      }
    }
    // 锚点 3n + 限位 2n + 接触 MAX_CONTACTS + 摩擦 2·MAX_CONTACTS + 驱动 3n + 3
    this.cap = this.n * 8 + MAX_CONTACTS * 6 + 4
    this.a = new Float64Array(this.cap * this.cap)
    this.l = new Float64Array(this.cap * this.cap)
    this.rhs = new Float64Array(this.cap)
    this.mu = new Float64Array(this.cap)
    this.muA = new Float64Array(this.cap)
    this.mu0 = new Float64Array(this.cap)
    this.muFull = new Float64Array(this.cap)
    this.anchorRows = []
    for (let j = 0; j < this.n; j++) {
      for (let i = 0; i < 3; i++) {
        const row = makeRow()
        row.kind = ROW_ANCHOR
        row.index = j * 3 + i
        row.a = joints[j]!.child
        row.b = joints[j]!.parent
        row.n.copy(WORLD_AXES[i]!)
        row.lin = true
        this.anchorRows.push(row)
      }
    }
    this.limitRows = Array.from({ length: this.n * 2 }, makeRow)
    this.contactRows = Array.from({ length: MAX_CONTACTS }, makeRow)
    this.pads = Array.from({ length: MAX_CONTACTS }, () => ({
      a: null as unknown as EngineBody,
      b: null,
      point: new THREE.Vector3(),
      start: new THREE.Vector3(),
      normal: new THREE.Vector3(),
      load: 0,
      radius: 0,
      t1: makeRow(),
      t2: makeRow(),
      yaw: makeRow(),
      slide: false,
      spin: false,
      spentT: 0,
      spentY: 0,
    }))
    this.contacts = Array.from({ length: MAX_CONTACTS }, (_, i) => makeContact(i))
    this.incRow = bodies.map(() => [])
    this.incT = bodies.map(() => [])
    this.incU = bodies.map(() => [])
    this.rowAt = new Array<Row>(this.cap)
    this.accKeep = new Float64Array(this.bodyCount * 6)
    this.accTele = new Float64Array(this.bodyCount * 6)
    this.anchorKeep = new Float64Array(this.n * 3)
    this.dropped = new Uint8Array(this.cap)
    this.dxc = new Float64Array(this.bodyCount * 3)
    this.dth = new Float64Array(this.bodyCount * 3)
    this.w = new Float64Array(this.cap * 3)
    this.gap = new Float64Array(this.n * 3)
    this.bans = new Uint8Array(this.n * KINDS)
    this.touched = new Uint8Array(this.n * KINDS)
    for (let j = 0; j < this.n; j++) {
      const joint = this.joints[j]!
      if (joint.spec.anatomy === null) continue
      for (let k = 0; k < 2; k++) {
        const row = makeRow()
        row.kind = ROW_DRIVE
        row.a = joint.child
        row.b = joint.parent
        row.lin = false
        row.joint = j
        this.comfortPool.push({
          mode: 'comfort',
          slot: k === 0 ? 'swing' : 'twist',
          joint: j,
          body: joint.child,
          other: joint.parent,
          target: null,
          kp: 0,
          kd: 0,
          compliance: 0,
          maxLoad: Infinity,
          saturated: false,
          lastLoad: 0,
          rows: [row],
        })
      }
    }
  }

  /** 最近一个子步进求解的驱动条目（诊断用）。 */
  activeDrives(): readonly DriveEntry[] {
    return this.drives
  }

  /** 地面接触反力的压力中心（按摩擦垫法向载荷加权；没有地面接触时返回 false）。 */
  centerOfPressure(out: THREE.Vector3): boolean {
    out.set(0, 0, 0)
    let total = 0
    for (let p = 0; p < this.padCount; p++) {
      const pad = this.pads[p]!
      if (pad.b !== null || !(pad.load > 0)) continue
      out.addScaledVector(pad.point, pad.load)
      total += pad.load
    }
    if (!(total > 1e-12)) return false
    out.divideScalar(total)
    return true
  }

  /** 清掉跨子步的接触载荷 / 停用 / 驱动缓存（体段状态被外部整体重置时调用）。 */
  clearTransient(): void {
    this.posLoad.clear()
    this.lastNormal.clear()
    this.lastVelLoad.clear()
    this.seenContacts.clear()
    this.bannedContacts.length = 0
    this.contactCount = 0
    this.padCount = 0
    this.rowCount = 0
    this.driveActive = 0
    this.stickActive = 0
    this.rowCount = 0
    this.drives.length = 0
    this.baseDrives = []
    this.stickOn = false
  }

  /** 每个子步开头调用：清掉「进速度的那一份」跨轮的记账。 */
  beginSubstep(): void {
    this.anchorKeep.fill(0)
  }

  /**
   * 位置级约束投影（主动集迭代）。
   *
   * 每轮解两次：
   *   · 整体解 = 锚点 + 接触 + 限位行，右端是要消掉的间隙与穿透。限位行的修正、它带出的锚点
   *     跟随、以及间隙里「不是相对速度带来的」那部分，只挪位置。
   *   · 进速度的一份 = 锚点 + 接触（不含限位行），右端只取「相对速度带来的那部分」（Ċ·h）。
   *     这一份把相对速度消掉，动能变化恒为 −½·ĊᵀG⁻¹Ċ ≤ 0。
   * 接触法向行是单边的：解出来是「拉」就停用这个接触后重解，绝不把拉施加出去（接触修正进
   * 速度，拉一下等于地面把物体往下拽）。
   */
  solve(): void {
    this.driveOn = false
    this.posLoad.clear()
    this.seenContacts.clear()
    this.bans.fill(0)
    this.touched.fill(0)
    this.bannedContacts.length = 0
    const base = this.n * 3
    for (let round = 0; round < MAX_ROUNDS; round++) {
      this.rowCount = 0
      for (let j = 0; j < this.n; j++) this.evaluateJoint(j, LIMIT_TOL, null)
      this.detectContacts(false)
      this.buildPads()
      let limitActive = this.assignIndices(true)
      if (round > 0 && limitActive === 0 && this.contactActive === 0 && this.maxGap < 1e-6) break
      let solved = false
      // 位置级主动集同样要按接触/限位数给足轮数：每轮只剔除一批受拉的单边行，堆叠
      // 布娃娃的一帧里 20 多个接触往往要剔除好几批，固定 4 轮不够时整轮位置投影
      // （含锚点与限位）被跳过，穿透与限位误差攒到下一子步再一次性顶回去，抬升势能。
      const maxPosAttempts = MAX_ROUNDS + 1 + this.contactCount + this.rowCount
      for (let attempt = 0; attempt < maxPosAttempts && !solved; attempt++) {
        limitActive = this.assignIndices(true)
        if (!this.assemble(false, true, true)) {
          if (limitActive > 0) {
            // 限位行和别的行互相矛盾（过约束，例如体段两端都被钉住时铰链轴对不齐）：锚点优先，
            // 本子步内停用这些行
            this.banLimitRows()
            limitActive = 0
          }
          if (!this.assemble(false, true, true)) {
            // 接触行过约束（体段被夹死在碰撞体之间）：本子步内停用这些接触
            this.banContacts()
            if (!this.assemble(false, true, false)) {
              // 只有锚点还解不出来：真出问题了
              this.failures++
              break
            }
          }
        }
        // 单边行解出来是「拉」的一律停用后重解（接触 μ < 0，限位 μ > 0），绝不把拉施加出去
        if (this.dropPulled(this.mu) || this.dropPulledLimits(this.mu)) continue
        this.muA.set(this.mu.subarray(0, base))
        this.muFull.set(this.mu.subarray(0, base + this.contactActive))
        if (limitActive === 0 && this.contactActive === 0 && this.splitMax < 1e-12) {
          // 没有接触与限位行，且整体解与进速度那份的右端完全一样：两次解是同一个解
          this.mu0.set(this.mu.subarray(0, base))
        } else if (this.assemble(false, false, false)) {
          this.mu0.set(this.mu.subarray(0, base))
        } else {
          // 第二次求解失败（极少见）：锚点退回整体解里的那一份
          this.mu0.set(this.muA)
        }
        solved = true
      }
      if (!solved) break
      this.apply()
      this.recordPosLoad()
      this.rounds++
      for (let r = 0; r < this.rowCount; r++) {
        const row = this.limitRows[r]!
        if (row.index < 0) continue
        // 留下的单边限位行都是往限位内推的（μ ≤ 0）：标记「位置级挪动过」，速度级把它当在限位上
        if (row.unilateral) this.touched[row.joint * KINDS + row.limitKind] = 1
        row.index = -1
      }
      for (let ci = 0; ci < this.contactCount; ci++) this.contactRows[this.contacts[ci]!.normal]!.index = -1
      if (limitActive === 0) break
    }
    // 收尾：检测在每轮挪动之前，最后几轮的限位挪动可能把体段推进了碰撞体。再检测一次，只解锚点
    // 与接触（不带限位行），保证子步结束时没有残留穿透。挪动只改位置不进速度，但抬起来的势能是
    // 白捡的：实测落定后髋与脊柱的限位行每子步把大腿末端压进地面 0.3 到 0.6mm，下一子步再顶出来，
    // 位置级因此每子步涨 0.03J，人偶一直抽搐不落定。
    this.bannedContacts.length = 0
    this.rowCount = 0
    this.detectContacts(false)
    this.buildPads()
    const maxTailAttempts = MAX_ROUNDS + 1 + this.contactCount
    for (let attempt = 0; attempt < maxTailAttempts; attempt++) {
      this.assignIndices(true)
      if (this.contactActive === 0) break
      if (!this.assemble(false, true, true)) {
        this.banContacts()
        if (!this.assemble(false, true, false)) {
          this.failures++
          break
        }
      }
      if (this.dropPulled(this.mu)) continue
      this.muA.set(this.mu.subarray(0, base))
      this.muFull.set(this.mu.subarray(0, base + this.contactActive))
      if (this.assemble(false, false, false)) this.mu0.set(this.mu.subarray(0, base))
      else this.mu0.set(this.muA)
      this.apply()
      this.recordPosLoad()
      this.rounds++
      break
    }
    for (let ci = 0; ci < this.contactCount; ci++) this.contactRows[this.contacts[ci]!.normal]!.index = -1
    this.solvePositionFriction()
    this.flushLoads()
  }

  /**
   * 位置级摩擦投影（只挪位置、不进速度）：位置级的锚点投影每子步会把被接触顶起来的脚顺带挪一点
   * 切向（实测 8 倍增益下每子步 4μm，约 4mm/s；增益越小越快），速度级的静摩擦行只能把速度清零、
   * 管不了已挪过的位置。这里把每个被压着的垫的垫心拉回本子步起点（切向位移归零）：与锚点、接触
   * 行放进同一个系统解，再全部记成 tele（mu0 置零，速度差分不受影响）。
   */
  private solvePositionFriction(): void {
    if (this.padCount === 0) return
    // 高冲击（有超过 1mm 的穿透还压在接触里）时不投影：撞击子步由接触推出主导，此时再拉切向
    // 会把体段拖进相邻接触（实测布娃娃落地穿深从 5.6mm 涨到 10.2mm）。
    for (let ci = 0; ci < this.contactCount; ci++) if (this.contacts[ci]!.gap < -1e-3) return
    let moved = false
    for (let p = 0; p < this.padCount; p++) {
      const pad = this.pads[p]!
      // 只投影对着静态世界的垫（脚、手撑地）：体段之间的自碰撞垫在速度级处理，位置级再投影
      // 会与锚点、自碰撞行互相拉锯（实测布娃娃落地锚间隙涨到 147μm、穿深 11.5mm、4 秒还
      // 在动）。没有接触世界的垫跳过。
      pad.slide = pad.b !== null
      pad.spin = pad.b !== null
      if (pad.slide && pad.spin) continue
      // 用本子步开始时的位置（xPrev / dPrev）反算垫心这个物质点的起点
      _q2.copy(pad.a.d).invert()
      _v3.subVectors(pad.point, pad.a.x).applyQuaternion(_q2)
      pad.start.copy(_v3).applyQuaternion(pad.a.dPrev).add(pad.a.xPrev)
      _v5.subVectors(pad.point, pad.start)
      const e1 = _v5.dot(pad.t1.n)
      const e2 = _v5.dot(pad.t2.n)
      const et = Math.hypot(e1, e2)
      // 相对本子步起点的偏航角（世界系 delta = d · dPrev⁻¹，取绕垫法线的分量）
      _qRel.copy(pad.a.dPrev).invert()
      _qDelta.copy(pad.a.d).multiply(_qRel)
      if (_qDelta.w < 0) _qDelta.set(-_qDelta.x, -_qDelta.y, -_qDelta.z, -_qDelta.w)
      const sinHalf = _qDelta.x * pad.normal.x + _qDelta.y * pad.normal.y + _qDelta.z * pad.normal.z
      const yaw = 2 * Math.atan2(sinHalf, _qDelta.w)
      const yawPath = Math.abs(yaw) * pad.radius
      if (et < 1e-7 && yawPath < 1e-7) continue
      // 只投影「慢爬」量级（每子步 POSITION_FRICTION_STEP 以内）：翻滚 / 滑动中的体段每子步切向位移远大于它，
      // 不投影（实测投影它们会把布娃娃 4 秒落定搅黄、落定后机械能涨 1J）；静爬（每子步几 μm）
      // 会被整量拉回。
      if (et > POSITION_FRICTION_STEP) pad.slide = true
      if (yawPath > POSITION_YAW_STEP) pad.spin = true
      if (pad.slide && pad.spin) continue
      moved = true
    }
    if (!moved) return
    const base = this.n * 3
    this.stickOn = true
    this.stickYaw = true
    for (let attempt = 0; attempt <= MAX_ROUNDS; attempt++) {
      this.assignIndices(true)
      if (this.stickActive === 0) break
      if (!this.assemble(false, true, true)) break
      // 锥面：切向修正折成每子步冲量（μ / h），与法向载荷比
      let dropped = false
      for (let p = 0; p < this.padCount; p++) {
        const pad = this.pads[p]!
        if (pad.slide) continue
        let load = 0
        for (let ci = 0; ci < this.contactCount; ci++) {
          const c = this.contacts[ci]!
          if (c.a !== pad.a || c.b !== pad.b || c.n.dot(pad.normal) <= 0.98) continue
          load += Math.max(this.lastNormal.get(c.key) ?? 0, this.lastVelLoad.get(c.key) ?? 0)
        }
        const jt = Math.hypot(pad.t1.index >= 0 ? this.mu[pad.t1.index]! : 0, pad.t2.index >= 0 ? this.mu[pad.t2.index]! : 0) / this.h
        if (!pad.slide && jt > this.friction * load) {
          pad.slide = true
          dropped = true
        }
        if (!pad.spin && pad.yaw.index >= 0 && Math.abs(this.mu[pad.yaw.index]!) / this.h > this.friction * load * pad.radius) {
          pad.spin = true
          dropped = true
        }
      }
      if (dropped && attempt < MAX_ROUNDS) continue
      this.muFull.set(this.mu.subarray(0, base + this.contactActive + this.stickActive))
      this.muA.set(this.mu.subarray(0, base))
      this.mu0.fill(0, 0, base)
      this.apply()
      this.rounds++
      break
    }
    for (let ci = 0; ci < this.contactCount; ci++) this.contactRows[this.contacts[ci]!.normal]!.index = -1
    for (let p = 0; p < this.padCount; p++) {
      const pad = this.pads[p]!
      pad.t1.index = -1
      pad.t2.index = -1
      pad.yaw.index = -1
    }
    this.stickOn = false
    this.stickYaw = true
  }

  /**
   * 把本轮位置级整体解里各接触行的冲量折成「每子步法向冲量」（μ / h，与速度级冲量同量纲）累进 posLoad。
   * 静摩擦的锥面预算用它：站立时法向支撑是位置级把重力下落推回去的那一份，速度级的法向行常常
   * 根本不给冲量（体段预测速度已被位置级消掉），拿速度级冲量当预算的话静摩擦永远是零。
   */
  private recordPosLoad(): void {
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = this.contacts[ci]!
      const row = this.contactRows[c.normal]!
      if (row.index < 0) continue
      const m = this.muFull[row.index]! / this.h
      if (m > 0) this.posLoad.set(c.key, (this.posLoad.get(c.key) ?? 0) + m)
    }
  }

  /** 子步末把 posLoad 写成 lastNormal（没动静的接触按 0.9 衰减，离开接触的删掉）。 */
  private flushLoads(): void {
    // 位置级多轮里被 ban 的接触会从本子步后续检测消失，solve() 末尾的 contactCount 可能只剩
    // 几条；按 seenContacts（本子步见过的全部键）与 posLoad 维护载荷表，按截断后的接触表删
    // 会把还在接触的载荷全丢掉，速度级建不出静摩擦垫。
    const present = new Set<number>(this.seenContacts)
    for (let ci = 0; ci < this.contactCount; ci++) present.add(this.contacts[ci]!.key)
    const loaded = new Set<number>()
    for (const [key, load] of this.posLoad) {
      if (load > 0) {
        this.lastNormal.set(key, load)
        loaded.add(key)
        present.add(key)
      }
    }
    for (const key of present) {
      if (loaded.has(key)) continue
      const prev = this.lastNormal.get(key)
      if (prev === undefined) continue
      if (prev * 0.9 > 1e-6) this.lastNormal.set(key, prev * 0.9)
      else this.lastNormal.delete(key)
    }
    for (const key of [...this.lastNormal.keys()]) if (!present.has(key)) this.lastNormal.delete(key)
    for (const key of [...this.lastVelLoad.keys()]) if (!present.has(key)) this.lastVelLoad.delete(key)
  }

  /**
   * 速度级约束求解：把锚点相对速度归零，单边限位行只去掉「接近限位」的相对角速度，接触行
   * 去掉超出间隙允许值的逼近速度，驱动行按隐式 PD 补速度，静摩擦垫在主解里当软行解；出锥
   * 被撤掉静摩擦行的垫交给 applyFriction 按锥面施加动摩擦。
   *
   * 矩阵与位置级同一个 G，右端换成速度：锚点 −ġ，单边行 −max(0, v̇)。解出来的冲量
   * [J; λ] 满足 G·[J; λ] = −[ġ; v̇]，动能变化 = [J; λ]ᵀ·[ġ; v̇] + ½·[J; λ]ᵀ·G·[J; λ]
   * = −½·[J; λ]ᵀ·G·[J; λ] ≤ 0，所以这一步只会耗散，不会泵能量。
   */
  solveVelocity(): void {
    this.driveOn = true
    this.updateDrive()
    this.bans.fill(0)
    this.bannedContacts.length = 0
    this.rowCount = 0
    // 位置级刚挪动过的行也算「在限位上」：挪动有二阶残差，关节可能落在限位内侧一点点
    for (let j = 0; j < this.n; j++) this.evaluateJoint(j, -VEL_TOL, this.touched)
    this.detectContacts(true)
    for (let r = 0; r < this.rowCount; r++) {
      const row = this.limitRows[r]!
      const joint = this.joints[row.joint]!
      row.skip = row.unilateral && !(_v1.subVectors(joint.child.w, joint.parent.w).dot(row.n) > 0)
    }
    this.buildPads()
    this.stickOn = true
    const limitActive = this.assignIndices(true)
    if (limitActive === 0 && this.contactActive === 0 && this.driveActive === 0 && this.stickActive === 0) {
      // 真的没有可解的：无接触、无限位、无驱动、无静摩擦垫。早先条件只看限位与接触，站立时
      // 接触行不活跃（法向支撑被位置级接走了）就整轮跳过：驱动、锚点、静摩擦全没解，重力每
      // 子步留下 −g·h 的速度，3 个子步一个循环地抖。
      this.stickOn = false
      this.padCount = 0
      this.stickCount = 0
      return
    }
    // 主动集：单边行解出来是「拉」的停用后重解（接触 μ < 0，限位 μ > 0）；静摩擦垫出锥的停用
    // 对应的行重解。最后一轮（attempt = MAX_ROUNDS + 1）不再检查，直接施加。
    let applied = false
    // 主动集上限：单边接触每轮只剔除解出受拉的那一批，剔除后载荷重新分配，可能又有下一批
    // 接触变成受拉（实测 walk 迈步帧的足底接触要依次剔除 4 到 5 轮，超过固定 5 轮时整轮
    // 约束与驱动都不施加，身体只剩重力自由落体，骨盆从第 230 帧起下沉）。按本轮接触数
    // 与限位行数给足空间；正常情况下第一轮就收敛，不会增加开销。
    const maxAttempts = MAX_ROUNDS + 1 + this.contactCount + this.rowCount
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      this.assignIndices(true)
      if (!this.assemble(true, true, true)) {
        // 过约束：本子步内停用全部限位行；还不行再停用接触（锚点相对速度本来就很小，不补解）
        this.banLimitRows()
        if (!this.assemble(true, true, true)) {
          this.banContacts()
          break
        }
      }
      // 力矩 / 力上限（主动器饱和）：输出的驱动冲量超限就撤掉那条驱动行、把夹到上限的冲量按
      // 超限时的方向当恒力先加给体段，再重解（最多 4 轮）。不能缩右端：软行缩到 0 会变成
      // 强刹车，被别的行经锚点传回来的反作用力矩照样超限（纪律 20）。
      for (let sat = 0; sat < 4; sat++) {
        if (!this.saturateDrives()) break
        if (!this.assemble(true, true, true)) break
      }
      const pulled = this.dropPulled(this.mu) || this.dropPulledLimits(this.mu)
      const slid = this.dropSlidingPads(this.mu)
      if (pulled) {
        if (attempt < maxAttempts - 1) continue
        break // 最后一轮还在拉：不施加（位置级已经保证不穿透）
      }
      if (slid && attempt < maxAttempts - 1) continue
      this.applyVelocity()
      this.rounds++
      applied = true
      break
    }
    this.stickOn = false
    // 记下速度级法向解的各接触冲量（后置动摩擦的预算与下一子步的摩擦垫载荷按它算）
    const velPresent = new Set<number>()
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = this.contacts[ci]!
      velPresent.add(c.key)
      const lambda = applied && c.active ? this.mu[this.contactRows[c.normal]!.index]! : 0
      this.normalImpulse[ci] = lambda
      if (lambda > 0) this.lastVelLoad.set(c.key, lambda)
      else this.lastVelLoad.delete(c.key)
    }
    for (const key of [...this.lastVelLoad.keys()]) if (!velPresent.has(key)) this.lastVelLoad.delete(key)
    if (applied) this.applyFriction()
    else this.stickCount = 0
    for (let r = 0; r < this.rowCount; r++) this.limitRows[r]!.index = -1
    for (let ci = 0; ci < this.contactCount; ci++) this.contactRows[this.contacts[ci]!.normal]!.index = -1
    for (let p = 0; p < this.padCount; p++) {
      const pad = this.pads[p]!
      pad.t1.index = -1
      pad.t2.index = -1
      pad.yaw.index = -1
    }
  }

  /**
   * 按上一子步被压着的接触建摩擦垫（见 FrictionPad）：垫心、法线按法向冲量加权，并填好三条静
   * 摩擦行。垫的软硬按「等效逆质量 / STICK_GAIN」。
   */
  private buildPads(): void {
    const { contacts, pads } = this
    this.padCount = 0
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = contacts[ci]!
      // 法向载荷取位置级与速度级两种记账的较大者：位置级闸门修好后，静置支撑主要由速度级
      // 法向行承担（位置级法向冲量接近零），只读 lastNormal 会漏掉绝大多数有支撑的接触，
      // 静摩擦垫建不起来；两者是同一份支撑，不能相加。
      const load = Math.max(this.lastNormal.get(c.key) ?? 0, this.lastVelLoad.get(c.key) ?? 0)
      if (!(load > 0)) continue
      let pad: FrictionPad | undefined
      for (let p = 0; p < this.padCount; p++) {
        const q = pads[p]!
        if (q.a === c.a && q.b === c.b && _v7.copy(q.normal).normalize().dot(c.n) > 0.98) {
          pad = q
          break
        }
      }
      if (pad === undefined) {
        pad = pads[this.padCount++]!
        pad.a = c.a
        pad.b = c.b
        pad.load = 0
        pad.point.set(0, 0, 0)
        pad.normal.set(0, 0, 0)
        pad.slide = false
        pad.spin = false
        pad.spentT = 0
        pad.spentY = 0
      }
      pad.load += load
      pad.point.addScaledVector(c.point, load)
      pad.normal.addScaledVector(c.n, load)
    }
    for (let p = 0; p < this.padCount; p++) {
      const pad = pads[p]!
      pad.point.divideScalar(pad.load)
      pad.normal.normalize()
      // 垫半径按同组全部接触点（包括本子步法向冲量恰为零的近接触点）的均方根距离算：
      // 平脚掌的载荷常常集中在某一两个球上，按载荷加权会把半径压到最小值，偏航摩擦预算
      // 随之缩水，脚被位置级解算带着绕竖轴慢慢拧走。几何接触斑的半径才是这块垫的力臂。
      let spread = 0
      let spreadCount = 0
      for (let ci = 0; ci < this.contactCount; ci++) {
        const c = contacts[ci]!
        if (c.a !== pad.a || c.b !== pad.b || c.n.dot(pad.normal) <= 0.98) continue
        spread += c.point.distanceToSquared(pad.point)
        spreadCount++
      }
      pad.radius = Math.max(spreadCount > 0 ? Math.sqrt(spread / spreadCount) : 0, MIN_PATCH_RADIUS)
      // 落地脚掌的作用点取整块接触斑的几何中心：平脚掌支撑点每子步在脚跟脚尖间移动，
      // 摩擦约束点跟着载荷跑会让双脚站立出现几毫米低频摆动；手与其它体段的接触斑小且
      // 接触点不共面，仍按载荷加权垫心，避免把摩擦加在接触空档上。
      const isFoot = pad.a.spec.name === 'footL' || pad.a.spec.name === 'footR'
      if (isFoot && pad.b === null && spreadCount > 0) {
        _padCenter.set(0, 0, 0)
        let geoCount = 0
        for (let ci = 0; ci < this.contactCount; ci++) {
          const c = contacts[ci]!
          if (c.a !== pad.a || c.b !== pad.b || c.n.dot(pad.normal) <= 0.98) continue
          _padCenter.add(c.point)
          geoCount++
        }
        _padCenter.divideScalar(geoCount)
        let geoSpread = 0
        for (let ci = 0; ci < this.contactCount; ci++) {
          const c = contacts[ci]!
          if (c.a !== pad.a || c.b !== pad.b || c.n.dot(pad.normal) <= 0.98) continue
          geoSpread += c.point.distanceToSquared(_padCenter)
        }
        pad.point.copy(_padCenter)
        pad.radius = Math.max(Math.sqrt(geoSpread / geoCount), MIN_PATCH_RADIUS)
      }
      // 垫心这个物质点在本子步起点的位置（用体段的 xPrev / dPrev 反算）
      _q2.copy(pad.a.d).invert()
      _v3.subVectors(pad.point, pad.a.x).applyQuaternion(_q2)
      pad.start.copy(_v3).applyQuaternion(pad.a.dPrev).add(pad.a.xPrev)
      tangentBasis(pad.normal, _t1, _t2)
      _t3.subVectors(pad.point, worldCom(pad.a, _t4))
      if (pad.b !== null) _t3b.subVectors(pad.point, worldCom(pad.b, _t4))
      const fill = (row: Row, dir: THREE.Vector3, lin: boolean): void => {
        row.kind = ROW_DRIVE
        row.index = -1
        row.a = pad.a
        row.b = pad.b
        row.n.copy(dir)
        row.lin = lin
        if (lin) {
          row.ua.crossVectors(_t3, dir)
          if (pad.b !== null) row.ub.crossVectors(_t3b, dir)
          else row.ub.set(0, 0, 0)
        } else {
          row.ua.copy(dir)
          row.ub.copy(dir)
        }
        row.rate = 0
        row.soft = (pad.a.invMass + (pad.b === null ? 0 : pad.b.invMass)) / STICK_GAIN
      }
      fill(pad.t1, _t1, true)
      fill(pad.t2, _t2, true)
      fill(pad.yaw, pad.normal, false)
    }
  }

  /**
   * 静摩擦垫的锥面检查：切向合力超过 μ × 该垫法向冲量合计、或偏航力矩超过 μ × 法向冲量合计 ×
   * 垫半径的垫，停用对应的行，调用方随后重解；出锥的垫改由后置摩擦走动摩擦。返回是否停用了任何一个。
   */
  private dropSlidingPads(mu: Float64Array): boolean {
    let dropped = false
    for (let p = 0; p < this.padCount; p++) {
      const pad = this.pads[p]!
      if (pad.slide && pad.spin) continue
      if (pad.t1.index < 0 && pad.t2.index < 0 && pad.yaw.index < 0) continue
      // 法向载荷：速度级法向冲量优先（它才是物理上的支撑冲量）；速度级没有法向行时（站立时
      // 预测速度已被位置级消掉，法向行不活跃）才退到位置级折算的载荷。两者是同一份支撑的两
      // 种记账，相加就重复计数（实测 35° 平板载荷 1.45 倍于 mg·cosθ，本该滑动的被静摩擦撑住）。
      let velLoad = 0
      for (let ci = 0; ci < this.contactCount; ci++) {
        const c = this.contacts[ci]!
        if (c.a !== pad.a || c.b !== pad.b || c.n.dot(pad.normal) <= 0.98) continue
        const idx = this.contactRows[c.normal]!.index
        if (idx >= 0) velLoad += Math.max(0, mu[idx]!)
      }
      const load = velLoad > 0 ? velLoad : pad.load
      const jt = Math.hypot(pad.t1.index >= 0 ? mu[pad.t1.index]! : 0, pad.t2.index >= 0 ? mu[pad.t2.index]! : 0)
      if (!pad.slide && jt > this.friction * load) {
        pad.slide = true
        dropped = true
      }
      if (!pad.spin && pad.yaw.index >= 0 && Math.abs(mu[pad.yaw.index]!) > this.friction * load * pad.radius) {
        pad.spin = true
        dropped = true
      }
    }
    return dropped
  }

  /**
   * 给接触行、静摩擦行与限位行分配系统下标。布局是 锚点 | 接触行 | 静摩擦行 | 限位行 | 驱动行。
   * full = false 时只分配接触行。静摩擦垫的行只在 stickOn 时分配。返回进系统的限位行数。
   */
  private assignIndices(full: boolean): number {
    const base = this.n * 3
    let contactActive = 0
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = this.contacts[ci]!
      const rn = this.contactRows[c.normal]!
      rn.index = c.active ? base + contactActive++ : -1
    }
    this.contactActive = contactActive
    let stickActive = 0
    if (this.stickOn) {
      for (let p = 0; p < this.padCount; p++) {
        const pad = this.pads[p]!
        pad.t1.index = pad.slide ? -1 : base + contactActive + stickActive++
        pad.t2.index = pad.slide ? -1 : base + contactActive + stickActive++
        pad.yaw.index = pad.spin || !this.stickYaw ? -1 : base + contactActive + stickActive++
      }
    }
    this.stickActive = stickActive
    let limitActive = 0
    if (full) {
      for (let r = 0; r < this.rowCount; r++) {
        const row = this.limitRows[r]!
        const joint = this.joints[row.joint]!
        if (row.skip || this.bans[row.joint * KINDS + row.limitKind] === 1 || (joint.parent.invMass === 0 && joint.child.invMass === 0)) {
          row.index = -1
          continue
        }
        row.index = base + contactActive + stickActive + limitActive++
      }
    }
    let driveActive = 0
    if (this.driveOn) {
      for (const d of this.drives) {
        if (d.saturated) {
          for (const row of d.rows) row.index = -1
          continue
        }
        for (const row of d.rows) row.index = base + contactActive + stickActive + limitActive + driveActive++
      }
    }
    this.driveActive = driveActive
    return limitActive
  }

  /** 本子步内停用当前进系统的全部限位行。 */
  private banLimitRows(): void {
    for (let r = 0; r < this.rowCount; r++) {
      const row = this.limitRows[r]!
      if (row.index >= 0) {
        this.bans[row.joint * KINDS + row.limitKind] = 1
        row.index = -1
      }
    }
  }

  /**
   * 单边接触检查：法向冲量解出来是「拉」就把这个接触停用（本子步内，两次求解都不再含它）。
   * 返回是否停用了任何一个，调用方随后重解。
   *
   * 正间隙的预测闸门本来就不在支撑，解出负值时整批清掉；真正有穿透的接触一次只剔除冲量
   * 最负的一条再重解（标准主动集）。若按旧写法把所有负值一次清掉，撞击瞬间一堆正间隙闸门
   * 耦合出的负值会把脚下、手上的真实支撑接触一起误杀，手会持续穿地十几毫米。
   */
  private dropPulled(mu: Float64Array): boolean {
    let gateDropped = false
    let worst = -1
    let worstMu = 0
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = this.contacts[ci]!
      if (!c.active) continue
      const m = mu[this.contactRows[c.normal]!.index]!
      if (m >= 0) continue
      if (c.gap > 0) {
        this.bannedContacts.push(c.key)
        c.active = false
        gateDropped = true
        continue
      }
      if (m < worstMu) {
        worstMu = m
        worst = ci
      }
    }
    if (gateDropped) return true
    if (worst < 0) return false
    const c = this.contacts[worst]!
    this.bannedContacts.push(c.key)
    c.active = false
    return true
  }

  /**
   * 设置驱动：关节驱动按关节下标给（null = 不驱动），根驱动给骨盆质心的目标位置与支撑体段
   * （null = 不驱动）。根驱动按支撑体段数拆成同样多份，每份是骨盆与一个支撑体段之间的力对。
   */
  setDrives(joints: readonly (JointDrive | null)[], root: RootDrive | null, rootBody: EngineBody, anchors: readonly BodyAnchor[] = []): void {
    const list: DriveEntry[] = []
    joints.forEach((d, j) => {
      if (d === null) return
      const rows = [makeRow(), makeRow(), makeRow()]
      for (const row of rows) {
        row.kind = ROW_DRIVE
        row.a = this.joints[j]!.child
        row.b = this.joints[j]!.parent
        row.lin = false
        row.joint = j
      }
      list.push({
        mode: 'joint',
        slot: null,
        joint: j,
        body: this.joints[j]!.child,
        other: this.joints[j]!.parent,
        target: d.target,
        kp: d.kp,
        kd: d.kd,
        compliance: d.compliance ?? 0,
        maxLoad: d.maxTorque ?? Infinity,
        saturated: false,
        lastLoad: 0,
        rows,
      })
    })
    if (root !== null) {
      // 线性根驱动：world=true 时是作用于骨盆的单边外力（other=null）；否则与每个支撑体段
      // 成一对内力（按支撑体段数平分）。
      if (root.world === true) {
        const rows = [makeRow(), makeRow(), makeRow()]
        for (const row of rows) {
          row.kind = ROW_DRIVE
          row.a = rootBody
          row.b = null
          row.lin = true
        }
        list.push({
          mode: 'root',
          slot: null,
          joint: -1,
          body: rootBody,
          other: null,
          target: root.target,
          kp: root.kp,
          kd: root.kd,
          compliance: root.compliance ?? 0,
          maxLoad: root.maxForce ?? Infinity,
          saturated: false,
          lastLoad: 0,
          rows,
        })
      } else if (root.support.length > 0) {
        const share = 1 / root.support.length
        for (const name of root.support) {
          const other = this.bodies.find((b) => b.spec.name === name)
          if (other === undefined || other === rootBody) continue
          const rows = [makeRow(), makeRow(), makeRow()]
          for (const row of rows) {
            row.kind = ROW_DRIVE
            row.a = rootBody
            row.b = other
            row.lin = true
          }
          list.push({
            mode: 'root',
            slot: null,
            joint: -1,
            body: rootBody,
            other,
            target: root.target,
            kp: root.kp * share,
            kd: root.kd * share,
            compliance: root.compliance ?? 0,
            maxLoad: root.maxForce !== undefined ? root.maxForce * share : Infinity,
            saturated: false,
            lastLoad: 0,
            rows,
          })
        }
      }
      // 骨盆朝向驱动：world=true 时直接是作用于骨盆的外力矩；否则与支撑体段成力偶。
      if (root.orientation !== undefined) {
        const orient = root.orientation
        const adds: Array<EngineBody | null> = root.world === true
          ? [null]
          : root.support
            .map((name) => this.bodies.find((b) => b.spec.name === name) ?? null)
            .filter((b): b is EngineBody => b !== null && b !== rootBody)
        if (adds.length > 0) {
          const share = 1 / adds.length
          for (const other of adds) {
            const rows = [makeRow(), makeRow(), makeRow()]
            for (const row of rows) {
              row.kind = ROW_DRIVE
              row.a = rootBody
              row.b = other
              row.lin = false
              row.joint = -1
            }
            list.push({
              mode: 'rootOrient',
              slot: null,
              joint: -1,
              body: rootBody,
              other,
              target: orient.target,
              kp: orient.kp * share,
              kd: orient.kd * share,
              compliance: orient.compliance ?? 0,
              maxLoad: orient.maxTorque !== undefined ? orient.maxTorque * share : Infinity,
              saturated: false,
              lastLoad: 0,
              rows,
            })
          }
        }
      }
    }
    for (const anchor of anchors) {
      const body = this.bodies.find((b) => b.spec.name === anchor.body)
      if (body === undefined || body === rootBody) continue
      const rows = [makeRow(), makeRow()]
      for (const row of rows) {
        row.kind = ROW_DRIVE
        row.a = body
        row.b = null
        row.lin = true
      }
      list.push({
        mode: 'root',
        slot: null,
        joint: -1,
        body,
        other: null,
        target: anchor.target,
        kp: anchor.kp,
        kd: anchor.kd,
        compliance: 0,
        maxLoad: Infinity,
        saturated: false,
        lastLoad: 0,
        rows,
      })
    }
    this.baseDrives = list
  }

  /**
   * 每个子步开头刷新驱动行：轴、柔度项与「要补上的速度」（误差 × 增益）。
   *
   * 意图柔度按串联柔度折进等效刚度：kp_eff = 1 / (1/kp + compliance) = kp / (1 + kp·compliance)，
   * kd 按同一比例缩放（阻尼比不变）。被接触顶住时输出力矩 = kp_eff × 误差，柔度越大越早让位。
   *
   * 舒适度场（打开时）在每个有解剖限位的关节上加软恢复行：摆动 / 扭转的限位利用率超过 start
   * 后，朝「减小使用率」的方向给一个临界阻尼的恢复力矩，刚度 comfort.kp。行与驱动行同一套
   * 线性系统，所以同样受接触、限位、力矩上限的取舍；不超过 start 时那一行不存在。
   */
  private updateDrive(): void {
    const h = this.h
    this.drives.length = 0
    for (const d of this.baseDrives) {
      d.saturated = false
      const softScale = 1 / (1 + d.kp * d.compliance)
      const kp = d.kp * softScale
      const kd = d.kd * softScale
      const k = h * (kd + h * kp)
      const gain = kp / (kd + h * kp)
      if (d.mode === 'joint') {
        const joint = this.joints[d.joint]!
        // 误差旋转 Δq = 目标 · 当前⁻¹（父体段局部系），转到世界系
        _q.copy(joint.parent.d).invert().multiply(joint.child.d).invert()
        _dq.copy(d.target as THREE.Quaternion).multiply(_q)
        rotationVector(_dq, _v1).applyQuaternion(joint.parent.d)
      } else if (d.mode === 'rootOrient') {
        // 误差旋转 Δq = 目标 · 当前⁻¹（世界系 delta 朝向）
        _dq.copy(d.target as THREE.Quaternion).multiply(_q.copy(d.body.d).invert())
        rotationVector(_dq, _v1)
      } else {
        _v1.copy(d.target as THREE.Vector3).sub(worldCom(d.body, _v2))
      }
      // 根驱动的两个力都过各自的质心：力臂 = 质心相对刚体原点的偏移 × 轴（与右端量的「质心速度」一致）
      const leverA = d.mode === 'root' ? comOffset(d.body, _v2) : null
      const leverB = d.mode === 'root' && d.other !== null ? comOffset(d.other, _v2) : null
      // 水平锚定只建 x / z 两行（rows 长度 2），竖直分量留给接触与重力。
      const axes = d.rows.length === 2 ? [WORLD_AXES[0]!, WORLD_AXES[2]!] : WORLD_AXES
      const components = d.rows.length === 2 ? [0, 2] : [0, 1, 2]
      for (let i = 0; i < d.rows.length; i++) {
        const row = d.rows[i]!
        row.n.copy(axes[i]!)
        row.ua.copy(row.n)
        row.ub.copy(row.n)
        if (d.mode === 'rootOrient') {
          if (d.other === null) row.ub.set(0, 0, 0)
        } else {
          if (leverA !== null) row.ua.crossVectors(leverA, row.n)
          if (leverB !== null) row.ub.crossVectors(leverB, row.n)
        }
        row.soft = 1 / k
        row.rate = gain * _v1.getComponent(components[i]!)
      }
      this.drives.push(d)
    }
    const comfort = this.comfort
    if (comfort === null) return
    // comfortPool 按关节成对（摆动在前、扭转在后）：每条行各自判断是否超过起算利用率。
    for (let ci = 0; ci < this.comfortPool.length; ci++) {
      const d = this.comfortPool[ci]!
      const joint = this.joints[d.joint]!
      const spec = joint.spec
      const anatomy = spec.anatomy!
      const qRel = _q.copy(joint.parent.d).invert().multiply(joint.child.d)
      const { swing, twistAngle } = decomposeSwingTwist(qRel, spec.childAxis)
      const row = d.rows[0]!
      let active = false
      if (d.slot === 'swing') {
        const axisLocal = _v1.set(swing.x, swing.y, swing.z)
        const swingAngle = 2 * Math.acos(Math.min(1, Math.abs(swing.w)))
        if (axisLocal.lengthSq() > 1e-14 && swingAngle > 1e-9) {
          axisLocal.normalize()
          const dir = _v2.copy(axisLocal).cross(spec.childAxis).normalize()
          let maxDeg = 180
          if (anatomy.hinge !== undefined) {
            _v3.copy(anatomy.hinge.dir).normalize()
            maxDeg = dir.dot(_v3) >= 0 ? anatomy.hinge.maxDeg : anatomy.hinge.antiMaxDeg
          } else if (anatomy.swing !== undefined) {
            maxDeg = maxSwingForDir(anatomy.swing, dir)
          }
          const excess = swingAngle - comfort.start * maxDeg * DEG
          if (excess > 0) {
            const n = _v5.copy(axisLocal).applyQuaternion(joint.parent.d)
            const w = joint.child.angularInvMass(n) + joint.parent.angularInvMass(n)
            if (w > 1e-12) {
              const kd = 2 * Math.sqrt(comfort.kp / w)
              const gain = comfort.kp / (kd + h * comfort.kp)
              row.n.copy(n)
              row.ua.copy(n)
              row.ub.copy(n)
              row.soft = 1 / (h * (kd + h * comfort.kp))
              row.rate = -gain * excess
              row.index = -1
              active = true
            }
          }
        }
      } else {
        const twistMax = Math.max(Math.abs(anatomy.twist[0]), Math.abs(anatomy.twist[1])) * DEG
        const excess = Math.abs(twistAngle) - comfort.start * twistMax
        if (excess > 0 && Math.abs(twistAngle) > 1e-9) {
          const n = _v5.copy(spec.childAxis).applyQuaternion(joint.parent.d)
          const w = joint.child.angularInvMass(n) + joint.parent.angularInvMass(n)
          if (w > 1e-12) {
            const kd = 2 * Math.sqrt(comfort.kp / w)
            const gain = comfort.kp / (kd + h * comfort.kp)
            row.n.copy(n)
            row.ua.copy(n)
            row.ub.copy(n)
            row.soft = 1 / (h * (kd + h * comfort.kp))
            row.rate = -gain * excess * Math.sign(twistAngle)
            row.index = -1
            active = true
          }
        }
      }
      if (active) {
        d.saturated = false
        this.drives.push(d)
      }
    }
  }

  /**
   * 力矩 / 力上限（主动器饱和）：读本轮解出来的驱动冲量，超过上限的驱动按当前冲量方向夹到上限，
   * 把这份恒定冲量直接加给体段，然后撤掉该驱动的行并重解（调用方随后 assemble）。
   *
   * 为什么不能只缩右端：驱动行带柔度，右端缩到 0 时它变成「相对速度归零」的强刹车（在关节上
   * 是 1/(h·kd) 的刚度），别的驱动经锚点传过来的反作用力矩照样让它输出几十 N·m（实测把上限
   * 压到 3.5 N·m 时首帧仍输出 61.9 N·m）。饱和后这一子步里它就是一股恒力（力 / 力矩），方向
   * 沿超限那一刻的解，别的行（锚点、接触、限位）按「已经受了这股恒力」重解。
   */
  private saturateDrives(): boolean {
    let changed = false
    for (const d of this.drives) {
      if (d.saturated || !(d.maxLoad < Infinity)) continue
      let sq = 0
      for (const row of d.rows) {
        const m = row.index >= 0 ? this.mu[row.index]! : 0
        sq += m * m
      }
      if (sq <= 1e-24) continue
      const impulse = Math.sqrt(sq)
      if (impulse / this.h <= d.maxLoad * (1 + 1e-9)) continue
      const k = (d.maxLoad * this.h) / impulse
      if (d.mode === 'joint') {
        const joint = this.joints[d.joint]!
        for (let i = 0; i < 3; i++) {
          const row = d.rows[i]!
          const m = row.index >= 0 ? this.mu[row.index]! * k : 0
          this.applyAngularImpulse(joint.child, WORLD_AXES[i]!, m)
          this.applyAngularImpulse(joint.parent, WORLD_AXES[i]!, -m)
        }
      } else if (d.mode === 'rootOrient') {
        for (let i = 0; i < 3; i++) {
          const row = d.rows[i]!
          const m = row.index >= 0 ? this.mu[row.index]! * k : 0
          this.applyAngularImpulse(d.body, WORLD_AXES[i]!, m)
          if (d.other !== null) this.applyAngularImpulse(d.other, WORLD_AXES[i]!, -m)
        }
      } else if (d.mode === 'root') {
        for (let i = 0; i < 3; i++) {
          const row = d.rows[i]!
          const m = row.index >= 0 ? this.mu[row.index]! * k : 0
          _v6.copy(WORLD_AXES[i]!)
          this.applyImpulse(d.body, worldCom(d.body, _v7), _v6, m)
          if (d.other !== null) this.applyImpulse(d.other, worldCom(d.other, _v7), _v6, -m)
        }
      }
      for (const row of d.rows) row.index = -1
      d.saturated = true
      d.lastLoad = d.maxLoad
      changed = true
    }
    return changed
  }

  /**
   * 单边限位检查：限位行的冲量解出来是「往外拉」（μ > 0）就把这一行本子步内停用，调用方随后重解。
   *
   * 为什么必须在施加之前停用：限位行在系统里是等式，别的行（锚点、接触、别的限位）会要求关节
   * 转到限位之外去配合它们，解出来就是「拉」。早先的做法是照常施加、事后才停用这一行，等于
   * 每个子步都把关节往外拽一段：落定后脊柱与髋的摆动限位一直停在限位上，每子步被拽出去又被
   * 别的行拉回来，人偶抽搐不停。
   */
  private dropPulledLimits(mu: Float64Array): boolean {
    let dropped = false
    for (let r = 0; r < this.rowCount; r++) {
      const row = this.limitRows[r]!
      if (row.index < 0 || !row.unilateral) continue
      if (mu[row.index]! > 0) {
        this.bans[row.joint * KINDS + row.limitKind] = 1
        row.index = -1
        dropped = true
      }
    }
    return dropped
  }

  /** 本子步内停用全部接触（过约束时）。 */
  private banContacts(): void {
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = this.contacts[ci]!
      if (!c.active) continue
      this.bannedContacts.push(c.key)
      c.active = false
      this.contactRows[c.normal]!.index = -1
    }
    this.contactActive = 0
  }

  /**
   * 找接触并生成接触行。
   *
   * 位置级（velocity = false）：只把「预测位置下已经穿透」的接触放进系统，法向行的右端是
   * 推出量（封顶 MAX_PUSH）。速度级：把「逼近速度超过间隙允许值（间隙 / h）」的接触放进
   * 系统（预测接触，防穿透），法向行去掉超出的逼近速度。摩擦在 applyFriction 里按锥施加。
   */
  private detectContacts(velocity: boolean): void {
    const { bodies, contacts, contactRows, colliders } = this
    const base = this.n * 3
    this.contactCount = 0
    this.contactActive = 0
    // ① 静态碰撞体：每个采样球对每个碰撞体
    for (let ia = 0; ia < this.bodyCount; ia++) {
      const A = bodies[ia]!
      const sa = A.spec.spheres
      for (let k = 0; k < sa.length; k++) {
        _p1.copy(sa[k]!.center).applyQuaternion(A.d).add(A.x)
        const ra = sa[k]!.radius
        for (let ci = 0; ci < colliders.length; ci++) {
          const g = staticDistance(colliders[ci]!, _p1, _n1) - ra
          if (g >= CONTACT_MARGIN) continue
          _p2.copy(_p1).addScaledVector(_n1, -ra)
          this.offerContact(A, k, null, -1, ci, _p2, _n1, g)
        }
      }
    }
    // ② 自碰撞：球对球，关节直连与绑定姿态下就重叠的体段对除外，先用包围球粗筛
    for (let ia = 0; this.selfCollision && ia < this.bodyCount; ia++) {
      const A = bodies[ia]!
      const sa = A.spec.spheres
      const ca = comOffset(A, _ca)
      for (let ib = ia + 1; ib < this.bodyCount; ib++) {
        if (this.adjacent[ia * this.bodyCount + ib] === 1) continue
        const B = bodies[ib]!
        if (ca.distanceTo(comOffset(B, _cb)) > A.spec.boundRadius + B.spec.boundRadius + CONTACT_MARGIN) continue
        const sb = B.spec.spheres
        for (let k = 0; k < sa.length; k++) {
          _p1.copy(sa[k]!.center).applyQuaternion(A.d).add(A.x)
          const ra = sa[k]!.radius
          for (let m = 0; m < sb.length; m++) {
            _p3.copy(sb[m]!.center).applyQuaternion(B.d).add(B.x)
            const g = _p1.distanceTo(_p3) - ra - sb[m]!.radius
            if (g >= CONTACT_MARGIN) continue
            _n1.subVectors(_p1, _p3)
            const dist = _n1.length()
            if (dist > 1e-9) _n1.divideScalar(dist)
            else _n1.set(0, 1, 0)
            _p2.copy(_p1).addScaledVector(_n1, -ra)
            this.offerContact(A, k, B, m, -1, _p2, _n1, g)
          }
        }
      }
    }
    // ③ 法向行：右端按位置级 / 速度级分别算
    const h = this.h
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = contacts[ci]!
      const rn = contactRows[c.normal]!
      _v2.subVectors(c.point, worldCom(c.a, _v3))
      const hasB = c.b !== null
      if (hasB) _v4.subVectors(c.point, worldCom(c.b!, _v5))
      this.fillContactRow(rn, ci, c, _v2, hasB ? _v4 : null)
      if (!velocity) {
        // 位置级：把预测位置下的穿透推出去（单轮封顶），只挪位置。逼近速度不在这里消：位置级
        // 的线性化在撞击时残差能到毫米级，挪出来的位置误差再拉回就成能量；法向速度留给速度级
        // 求解（非弹性，动能变化恒为 −½·ĊᵀG⁻¹Ċ）。
        // 没穿透但已在间隙带宽内的接触也进系统，右端为 0：它是「不许再往里走」的闸门。限位行的
        // 挪动、锚点的跟随都会把体段往碰撞体里推（实测落定后大腿末端每子步被脊柱与髋的限位行
        // 压进地面 0.3 到 0.6mm），不在系统里的接触要等下一子步才把穿透顶出来，抬高的势能是白捡
        // 的，位置级因此每子步涨 0.03J。右端为 0 的行解出来若是「拉」（体段正在离开）就停用。
        const depth = Math.max(0, -c.gap)
        if (depth > this.maxPenetration) this.maxPenetration = depth
        // 右端 = −gap（不是 max(0, −gap)）：间隙为正时这是一个「允许合拢到零」的预测闸门。
        // 写成 0 等于把还在 4mm 间隙带里的接触焊成刚性杆（等式 Δgap = 0），别的约束一动就
        // 隔着空气顶住体段；正间隙时要合拢会让解出拉（μ < 0）被 dropPulled 撤掉，只有别的
        // 约束真把它推进来时才给正推力，最终间隙恰好停在 0。
        rn.rate = Math.min(-c.gap, MAX_PUSH)
      } else {
        // 速度级：只去掉超出「间隙 / h」的逼近速度（预测接触，防穿透）
        this.relVelocity(c, _v6)
        rn.rate = -Math.max(0, -_v6.dot(c.n) - Math.max(c.gap, 0) / h)
      }
      c.active = velocity ? rn.rate < 0 : c.gap < GATE_MARGIN
      rn.index = -1
    }
    void base
  }

  /**
   * 动摩擦：主解里出锥被撤掉静摩擦行的垫，在这里按锥面施加（在速度级主解之后，不进线性系统）。
   *
   * 做法：在垫心求切向相对速度，算出「一步停住」还差的切向冲量，大小夹在「μ × 该垫法向冲量
   * 合计 − 已用预算」以内；再量绕法线的相对角速度，用切向剩下的预算（√(limit² − J_t²) × 垫半径）
   * 停住偏航。只有偏航行出锥的垫，切向行已经在主解里施加过，预算从它算起。
   *
   * 预算按标量记（不是累计冲量向量）：向量累计再整体夹到锥面时，方向变了就会把之前施加的、
   * 与当前速度垂直的那部分冲量「撤销」，等于凭空给体段一份速度。逆着当前速度的冲量只耗散。
   */
  private applyFriction(): void {
    const { pads, mu, contacts, contactRows, normalImpulse } = this
    let stick = 0
    for (let p = 0; p < this.padCount; p++) {
      const pad = pads[p]!
      if (!pad.slide && !pad.spin) {
        stick++
        continue
      }
      let velLoad = 0
      for (let ci = 0; ci < this.contactCount; ci++) {
        const c = contacts[ci]!
        if (c.a !== pad.a || c.b !== pad.b || c.n.dot(pad.normal) <= 0.98) continue
        velLoad += Math.max(0, normalImpulse[ci]!)
      }
      const limit = this.friction * (velLoad > 0 ? velLoad : pad.load)
      pad.spentT = pad.slide ? 0 : Math.hypot(mu[pad.t1.index]!, mu[pad.t2.index]!)
      pad.spentY = 0
      for (let sweep = 0; sweep < FRICTION_SWEEPS; sweep++) {
        // ① 切向
        this.relVelocityAt(pad.a, pad.b, pad.point, _v6)
        _v6.addScaledVector(pad.normal, -_v6.dot(pad.normal))
        const mag = _v6.length()
        if (mag > 1e-12) {
          _v6.divideScalar(mag)
          const w = this.tangentInvMass(pad.a, pad.point, _v6) + (pad.b === null ? 0 : this.tangentInvMass(pad.b, pad.point, _v6))
          if (w > 1e-12) {
            const jt = Math.min(mag / w, limit - pad.spentT)
            if (jt > 0) {
              pad.spentT += jt
              // 冲量要逆着切向速度：_v6 是切向相对速度的方向，正号施加等于顺着滑移推一把
              this.applyImpulse(pad.a, pad.point, _v6, -jt)
              if (pad.b !== null) this.applyImpulse(pad.b, pad.point, _v6, jt)
            }
          }
        }
        // ② 偏航：切向冲量施加之后再量（它本身会带出偏航），用切向剩下的预算
        _v7.subVectors(pad.a.w, pad.b === null ? _v8.set(0, 0, 0) : pad.b.w)
        const spin = _v7.dot(pad.normal)
        const wy = pad.a.angularInvMass(pad.normal) + (pad.b === null ? 0 : pad.b.angularInvMass(pad.normal))
        if (Math.abs(spin) > 1e-12 && wy > 1e-12) {
          const yawLimit = Math.sqrt(Math.max(0, limit * limit - pad.spentT * pad.spentT)) * pad.radius
          const jy = Math.min(Math.abs(spin) / wy, yawLimit - pad.spentY)
          if (jy > 0) {
            pad.spentY += jy
            const torque = -Math.sign(spin) * jy
            this.applyAngularImpulse(pad.a, pad.normal, torque)
            if (pad.b !== null) this.applyAngularImpulse(pad.b, pad.normal, -torque)
          }
        }
      }
    }
    this.stickCount = stick
  }

  /** 接触点沿切向 t 的等效逆质量：1/m + (r × t)·I⁻¹·(r × t)。 */
  private tangentInvMass(body: EngineBody, point: THREE.Vector3, t: THREE.Vector3): number {
    _v7.subVectors(point, worldCom(body, _v8))
    _v9.crossVectors(_v7, t)
    return body.invMass + _v9.dot(body.applyInvInertia(_v9, _v8))
  }

  /** 在接触点沿 dir 给体段一个冲量 p（速度级）。 */
  private applyImpulse(body: EngineBody, point: THREE.Vector3, dir: THREE.Vector3, p: number): void {
    if (body.pinned) return
    _v7.subVectors(point, worldCom(body, _v8))
    _v9.crossVectors(_v7, dir).multiplyScalar(p)
    const dw = body.applyInvInertia(_v9, _v8)
    body.w.add(dw)
    // 原点速度 = 质心速度 − ω × c：角速度变了 dw，原点速度要跟着减 dw × c。
    // 质心偏移要写到 _v7：dw 就在 _v8 里，写进 _v8 会把 dw 覆盖成 c，叉积成了 c × c = 0，
    // 原点速度少减一个 dw × c，质心因此凭空多出 dw × c 的速度（实测摩擦一步灌进 +18J 到 +59J）。
    body.v.addScaledVector(dir, p * body.invMass).sub(_v9.crossVectors(dw, comOffset(body, _v7)))
  }

  /** 绕单位轴 n 的纯力矩冲量 L（速度级）。 */
  private applyAngularImpulse(body: EngineBody, n: THREE.Vector3, L: number): void {
    if (body.pinned) return
    _v9.copy(n).multiplyScalar(L)
    const dw = body.applyInvInertia(_v9, _v8)
    body.w.add(dw)
    // 同 applyImpulse：原点速度要跟着减 dw × 质心偏移
    body.v.sub(_v9.crossVectors(dw, comOffset(body, _v7)))
  }

  /** 收下一个接触候选：按间隙升序插进前 MAX_CONTACTS 个。 */
  private offerContact(a: EngineBody, ai: number, b: EngineBody | null, bi: number, slot: number, point: THREE.Vector3, n: THREE.Vector3, gap: number): void {
    const key = a.spec.index * 1e6 + ai * 1e4 + (b === null ? 50 + slot : b.spec.index * 100 + bi)
    this.seenContacts.add(key)
    if (this.bannedContacts.includes(key)) return
    const contacts = this.contacts
    let at = this.contactCount
    if (at < MAX_CONTACTS) this.contactCount++
    else if (gap >= contacts[MAX_CONTACTS - 1]!.gap) return
    else at = MAX_CONTACTS - 1
    while (at > 0 && contacts[at - 1]!.gap > gap) {
      copyContact(contacts[at]!, contacts[at - 1]!)
      at--
    }
    const c = contacts[at]!
    c.a = a
    c.b = b
    c.point.copy(point)
    c.n.copy(n)
    c.gap = gap
    c.key = key
    c.active = false
  }

  private fillContactRow(row: Row, ci: number, c: Contact, ra: THREE.Vector3, rb: THREE.Vector3 | null): void {
    row.kind = ROW_CONTACT
    row.index = -1
    row.a = c.a
    row.b = c.b
    row.n.copy(c.n)
    row.lin = true
    row.ua.crossVectors(ra, c.n)
    if (rb !== null) row.ub.crossVectors(rb, c.n)
    else row.ub.set(0, 0, 0)
    row.contact = ci
    row.rate = 0
    row.gap = c.gap
    row.key = c.key
  }

  /**
   * 接触点处 A 相对 B 的速度（世界系，用存储的 v / w）。v 是原点速度，力臂要从原点量起：
   * 接触点速度 = 原点速度 + ω ×（接触点 − 原点）。早先力臂从质心量，差一个 ω × 质心偏移，
   * 脚高速翻转时能差出几 m/s。
   */
  private relVelocity(c: Contact, out: THREE.Vector3): void {
    this.relVelocityAt(c.a, c.b, c.point, out)
  }

  /** 两体（b = null 表示静态世界）在世界系点 point 处的相对速度（a 减 b）。 */
  private relVelocityAt(a: EngineBody, b: EngineBody | null, point: THREE.Vector3, out: THREE.Vector3): void {
    out.subVectors(point, a.x)
    out.crossVectors(a.w, out).add(a.v)
    if (b !== null) {
      _v8.subVectors(point, b.x)
      _v8.crossVectors(b.w, _v8).add(b.v)
      out.sub(_v8)
    }
  }

  /**
   * 读当前状态下各关节的限位违反量，生成候选行（封顶到单轮最大修正角）。
   * 违反量不超过 tol 的不生成；touched 里标了「本子步位置级挪动过」的不受 tol 限制。
   */
  private evaluateJoint(j: number, tol: number, touched: Uint8Array | null): void {
    const joint = this.joints[j]!
    const spec = joint.spec
    const p = joint.parent
    const c = joint.child
    const push = (axis: THREE.Vector3, violation: number, unilateral: boolean, kind: number, force = false): void => {
      // 双边行两种模式都按 LIMIT_TOL 判定（微小错位不值得再解一轮速度级）；铰链锁死行在速度级
      // 用 force 强制建行（误差为零也要锁住垂直角速度）
      const wanted = force || violation > (unilateral ? tol : Math.max(tol, LIMIT_TOL)) || (unilateral && touched !== null && touched[j * KINDS + kind] === 1)
      if (!wanted || this.rowCount >= this.limitRows.length) return
      if (this.bans[j * KINDS + kind] === 1) return
      const row = this.limitRows[this.rowCount++]!
      row.kind = ROW_LIMIT
      row.a = c
      row.b = p
      row.joint = j
      row.n.copy(axis)
      row.violation = Math.min(violation, MAX_TELEPORT)
      row.unilateral = unilateral
      row.limitKind = kind
      row.index = -1
    }
    if (spec.hingeAxis !== null && spec.hingeRange !== null) {
      // ① 铰链轴对齐（双边）：子体段上的轴转到与父体段上的轴重合（锁死 twist）。
      const ap = _v1.copy(spec.hingeAxis).applyQuaternion(p.d)
      const ac = _v2.copy(spec.hingeAxis).applyQuaternion(c.d)
      // 行的约定是「相对转动 = −v·n」：绕 ac×ap 正转把 ac 转向 ap，所以 n 取反
      const cross = _v3.crossVectors(ap, ac)
      const sin = cross.length()
      if (sin > 1e-9) push(cross.divideScalar(sin), Math.atan2(sin, ac.dot(ap)), false, 0)
      // ② 量程（单边）：铰链角夹回区间。
      const qRel = _q.copy(p.d).invert().multiply(c.d)
      const childDir = _v4.copy(spec.childAxis).applyQuaternion(qRel)
      const alpha = signedAngleAbout(spec.parentDir, childDir, spec.hingeAxis)
      // alpha 绕 +轴正转增大：超上限要绕 +轴回转（n = +轴），低于下限要绕 −轴转（n = −轴）
      if (alpha > spec.hingeRange[1]) push(_v3.copy(spec.hingeAxis).applyQuaternion(p.d), alpha - spec.hingeRange[1], true, 1)
      else if (alpha < spec.hingeRange[0]) push(_v3.copy(spec.hingeAxis).applyQuaternion(p.d).negate(), spec.hingeRange[0] - alpha, true, 1)
      else if (touched !== null && touched[j * KINDS + 1] === 1) {
        // 位置级刚把它挪回量程内：按离哪一端近，往哪一端算
        const mid = (spec.hingeRange[0] + spec.hingeRange[1]) / 2
        const axis = _v3.copy(spec.hingeAxis).applyQuaternion(p.d)
        push(alpha >= mid ? axis : axis.negate(), 0, true, 1)
      }
      return
    }
    const anatomy = spec.anatomy
    if (anatomy === null) return
    const qRel = _q.copy(p.d).invert().multiply(c.d)
    const { swing, twistAngle } = decomposeSwingTwist(qRel, spec.childAxis)
    // ① twist 区间（单边，绕骨轴）。
    const lo = anatomy.twist[0] * DEG
    const hi = anatomy.twist[1] * DEG
    if (twistAngle > hi) push(_v1.copy(spec.childAxis).applyQuaternion(p.d), twistAngle - hi, true, 2)
    else if (twistAngle < lo) push(_v1.copy(spec.childAxis).applyQuaternion(p.d).negate(), lo - twistAngle, true, 2)
    else if (touched !== null && touched[j * KINDS + 2] === 1) {
      const axis = _v1.copy(spec.childAxis).applyQuaternion(p.d)
      push(twistAngle >= 0 ? axis : axis.negate(), 0, true, 2)
    }
    // ② swing 锥（单边，绕原摆动轴缩回限位角，方向不变）。
    const angle = swing.angleTo(IDENTITY)
    const u = _v1.set(swing.x, swing.y, swing.z)
    if (angle <= 1e-6 || u.lengthSq() < 1e-14) return
    u.normalize()
    const dir = _v2.crossVectors(u, spec.childAxis)
    if (dir.lengthSq() < 1e-12) return
    dir.normalize()
    let maxDeg = 180
    if (anatomy.hinge !== undefined) maxDeg = dir.dot(anatomy.hinge.dir) >= 0 ? anatomy.hinge.maxDeg : anatomy.hinge.antiMaxDeg
    else if (anatomy.swing !== undefined) maxDeg = maxSwingForDir(anatomy.swing, dir)
    if (angle > maxDeg * DEG) push(u.applyQuaternion(p.d), angle - maxDeg * DEG, true, 3)
    else if (touched !== null && touched[j * KINDS + 3] === 1) push(u.applyQuaternion(p.d), 0, true, 3)
  }

  /** 把一行挂到它两侧体段的关联表上（钉住的体段不挂）。 */
  private attach(row: Row): void {
    const a = row.a
    const bi = a.spec.index
    this.incRow[bi]!.push(row.index)
    this.incT[bi]!.push(1)
    const ua = row.lin ? row.ua : row.n
    this.incU[bi]!.push(ua.x, ua.y, ua.z)
    const b = row.b
    if (b !== null) {
      const bj = b.spec.index
      this.incRow[bj]!.push(row.index)
      this.incT[bj]!.push(-1)
      const ub = row.lin ? row.ub : row.n
      this.incU[bj]!.push(ub.x, ub.y, ub.z)
    }
  }

  /**
   * 组装并求解一轮；返回 false 表示矩阵不正定（没有施加任何修正）。
   *
   * velocity = true 时右端换成速度。withLimits = false 时不碰限位行（位置级第二次求解用）。
   */
  private assemble(velocity: boolean, withLimits: boolean, withContacts: boolean): boolean {
    const { n, a, l, rhs, mu, anchorRows, limitRows, contactRows, gap } = this
    const base = n * 3
    // ① 锚点：力臂、间隙（或相对速度）、右端
    let maxGap = 0
    let splitMax = 0
    for (let j = 0; j < n; j++) {
      const joint = this.joints[j]!
      const c = joint.child
      const p = joint.parent
      const row = anchorRows[j * 3]!
      _v1.copy(joint.spec.anchorChild).applyQuaternion(c.d).sub(comOffset(c, _v2))
      _v3.copy(joint.spec.anchorParent).applyQuaternion(p.d).sub(comOffset(p, _v2))
      // r × e_x = (0, rz, −ry)，r × e_y = (−rz, 0, rx)，r × e_z = (ry, −rx, 0)
      row.ua.set(0, _v1.z, -_v1.y)
      anchorRows[j * 3 + 1]!.ua.set(-_v1.z, 0, _v1.x)
      anchorRows[j * 3 + 2]!.ua.set(_v1.y, -_v1.x, 0)
      row.ub.set(0, _v3.z, -_v3.y)
      anchorRows[j * 3 + 1]!.ub.set(-_v3.z, 0, _v3.x)
      anchorRows[j * 3 + 2]!.ub.set(_v3.y, -_v3.x, 0)
      _v1.copy(c.x).add(_v2.copy(joint.spec.anchorChild).applyQuaternion(c.d))
        .sub(p.x).sub(_v2.copy(joint.spec.anchorParent).applyQuaternion(p.d))
      const len = _v1.length()
      if (len > maxGap) maxGap = len
      // 锚点相对速度（钉住的体段速度恒为 0）。锚点速度 = 原点速度 + ω ×（锚点 − 原点）。
      _v4.copy(joint.spec.anchorChild).applyQuaternion(c.d)
      _v5.copy(joint.spec.anchorParent).applyQuaternion(p.d)
      _v3.copy(c.w).cross(_v4).add(c.v)
      _v4.copy(p.w).cross(_v5).add(p.v)
      _v3.sub(_v4)
      if (velocity) {
        // 速度级：右端 = −锚点相对速度
        rhs[j * 3] = -_v3.x
        rhs[j * 3 + 1] = -_v3.y
        rhs[j * 3 + 2] = -_v3.z
      } else {
        const scale = len > MAX_ANCHOR_STEP ? MAX_ANCHOR_STEP / len : 1
        gap[j * 3] = _v1.x * scale
        gap[j * 3 + 1] = _v1.y * scale
        gap[j * 3 + 2] = _v1.z * scale
        if (withLimits) {
          // 整体解：把预测间隙整个消掉
          rhs[j * 3] = -gap[j * 3]!
          rhs[j * 3 + 1] = -gap[j * 3 + 1]!
          rhs[j * 3 + 2] = -gap[j * 3 + 2]!
          for (let i = 0; i < 3; i++) {
            const d = Math.abs(gap[j * 3 + i]! - _v3.getComponent(i) * this.h + this.anchorKeep[j * 3 + i]!)
            if (d > splitMax) splitMax = d
          }
        } else {
          // 进速度的一份：只消「存储速度带来的那部分间隙」（Ċ·h），再扣掉本子步前面几轮已经
          // 消掉的（anchorKeep）。右端永远是「还剩多少相对速度」，所以每一轮的动能变化恒为
          // −½·ĊᵀG⁻¹Ċ ≤ 0。锚点是双边的，不封顶也不按分量截断。
          rhs[j * 3] = -_v3.x * this.h - this.anchorKeep[j * 3]!
          rhs[j * 3 + 1] = -_v3.y * this.h - this.anchorKeep[j * 3 + 1]!
          rhs[j * 3 + 2] = -_v3.z * this.h - this.anchorKeep[j * 3 + 2]!
        }
      }
    }
    this.maxGap = maxGap
    this.splitMax = splitMax
    // ② 限位行：位置级右端 = −违反量，速度级右端 = −相对角速度沿轴的分量（单边行只取接近的那一半）
    let active = 0
    if (withLimits) {
      for (let r = 0; r < this.rowCount; r++) {
        const row = limitRows[r]!
        if (row.index < 0) continue
        active++
        if (velocity) {
          const joint = this.joints[row.joint]!
          const rate = _v1.subVectors(joint.child.w, joint.parent.w).dot(row.n)
          rhs[row.index] = row.unilateral ? -Math.max(0, rate) : -rate
        } else {
          rhs[row.index] = -row.violation
        }
      }
    }
    // ②b 接触行：右端在检测时算好。位置级是推出量（正数 = 推开）；速度级 rate 记的是「要去掉的
    // 逼近速度」（负数），右端取反才是要补上的分离速度，这样解出来的 μ > 0 才是推、μ < 0 才是拉，
    // 与单边检查一致。早先直接用 rate，速度级的接触冲量全是负的，一进系统就被当成「拉」停用，
    // 落地后每个子步都有人穿地。
    const normals = withContacts
    if (normals) {
      for (let ci = 0; ci < this.contactCount; ci++) {
        const c = this.contacts[ci]!
        const row = contactRows[c.normal]!
        if (row.index < 0) continue
        rhs[row.index] = velocity ? -row.rate : row.rate
      }
    }
    // ②b' 静摩擦垫的行（只在速度级主解里）：右端 = −垫心当前的切向相对速度 / 绕法线的相对角速度
    if (this.stickOn && withContacts) {
      for (let p = 0; p < this.padCount; p++) {
        const pad = this.pads[p]!
        if (velocity) {
          // 速度级：右端 = −垫心当前的切向相对速度 / 绕法线的相对角速度
          this.relVelocityAt(pad.a, pad.b, pad.point, _v6)
          if (pad.t1.index >= 0) rhs[pad.t1.index] = -_v6.dot(pad.t1.n)
          if (pad.t2.index >= 0) rhs[pad.t2.index] = -_v6.dot(pad.t2.n)
          if (pad.yaw.index >= 0) {
            _v6.subVectors(pad.a.w, pad.b === null ? _v7.set(0, 0, 0) : pad.b.w)
            rhs[pad.yaw.index] = -_v6.dot(pad.yaw.n)
          }
        } else {
          // 位置级摩擦投影：右端 = −垫心相对本子步起点的切向位移
          _v5.subVectors(pad.point, pad.start)
          if (pad.t1.index >= 0) rhs[pad.t1.index] = -_v5.dot(pad.t1.n)
          if (pad.t2.index >= 0) rhs[pad.t2.index] = -_v5.dot(pad.t2.n)
          if (pad.yaw.index >= 0) {
            _qRel.copy(pad.a.dPrev).invert()
            _qDelta.copy(pad.a.d).multiply(_qRel)
            if (_qDelta.w < 0) _qDelta.set(-_qDelta.x, -_qDelta.y, -_qDelta.z, -_qDelta.w)
            const sinHalf = _qDelta.x * pad.normal.x + _qDelta.y * pad.normal.y + _qDelta.z * pad.normal.z
            rhs[pad.yaw.index] = -2 * Math.atan2(sinHalf, _qDelta.w)
          }
        }
      }
    }
    // ②c 驱动行（只在速度级）：隐式 PD。目标是把相对速度（关节驱动是相对角速度，根驱动是骨盆与
    // 支撑体段的质心速度之差）拉到「误差 × 增益」，
    // 增益 = kp / (kd + h·kp)，对角元加 1 / (h·(kd + h·kp))。这样无论刚度多大都无条件稳定。
    if (this.driveOn) {
      for (const d of this.drives) {
        if (d.mode === 'joint') {
          _v1.subVectors(this.joints[d.joint]!.child.w, this.joints[d.joint]!.parent.w)
        } else if (d.mode === 'rootOrient') {
          // 骨盆角速度 − 支撑体段角速度（world=true / 无支撑体段时就是骨盆角速度）
          _v1.copy(d.body.w)
          if (d.other !== null) _v1.sub(d.other.w)
        } else {
          // 骨盆质心速度 − 支撑体段质心速度（力对的相对速度）
          _v1.crossVectors(d.body.w, comOffset(d.body, _v2)).add(d.body.v)
          if (d.other !== null) _v1.sub(_v3.crossVectors(d.other.w, comOffset(d.other, _v2)).add(d.other.v))
        }
        for (const row of d.rows) if (row.index >= 0) rhs[row.index] = -(_v1.dot(row.n) - row.rate)
      }
    }
    // ③ 关联表：锚点行、接触行、限位行、驱动行按下标升序挂到体段上
    for (let bi = 0; bi < this.bodyCount; bi++) {
      this.incRow[bi]!.length = 0
      this.incT[bi]!.length = 0
      this.incU[bi]!.length = 0
    }
    for (let r = 0; r < base; r++) {
      this.rowAt[r] = anchorRows[r]!
      this.attach(anchorRows[r]!)
    }
    if (normals) {
      for (let r = 0; r < this.contactCount; r++) {
        const row = contactRows[r]!
        if (row.index >= 0) {
          this.rowAt[row.index] = row
          this.attach(row)
        }
      }
    }
    if (this.stickOn && withContacts) {
      for (let p = 0; p < this.padCount; p++) {
        const pad = this.pads[p]!
        for (const row of [pad.t1, pad.t2, pad.yaw]) {
          if (row.index >= 0) {
            this.rowAt[row.index] = row
            this.attach(row)
          }
        }
      }
    }
    if (withLimits) {
      for (let r = 0; r < this.rowCount; r++) {
        const row = limitRows[r]!
        if (row.index >= 0) {
          this.rowAt[row.index] = row
          this.attach(row)
        }
      }
    }
    if (this.driveOn) {
      for (const d of this.drives) {
        for (const row of d.rows) {
          if (row.index < 0) continue
          this.rowAt[row.index] = row
          this.attach(row)
        }
      }
    }
    // ④ 逐体段把它的关联行两两耦合起来（只填下三角）
    const size = base + (normals ? this.contactActive : 0) + (this.stickOn && withContacts ? this.stickActive : 0) + active + (this.driveOn ? this.driveActive : 0)
    a.fill(0, 0, size * size)
    const w = this.w
    const rowAt = this.rowAt
    for (let bi = 0; bi < this.bodyCount; bi++) {
      const rows = this.incRow[bi]!
      const m = rows.length
      if (m === 0) continue
      const body = this.bodies[bi]!
      const invMass = body.invMass
      if (invMass === 0) continue
      // 世界系逆惯量（三列）
      const ix = body.applyInvInertia(WORLD_AXES[0]!, _v1)
      const i0 = ix.x, i1 = ix.y, i2 = ix.z
      const iy = body.applyInvInertia(WORLD_AXES[1]!, _v1)
      const i3 = iy.x, i4 = iy.y, i5 = iy.z
      const iz = body.applyInvInertia(WORLD_AXES[2]!, _v1)
      const i6 = iz.x, i7 = iz.y, i8 = iz.z
      const ts = this.incT[bi]!
      const us = this.incU[bi]!
      for (let k = 0; k < m; k++) {
        const ux = us[k * 3]!, uy = us[k * 3 + 1]!, uz = us[k * 3 + 2]!
        w[k * 3] = i0 * ux + i3 * uy + i6 * uz
        w[k * 3 + 1] = i1 * ux + i4 * uy + i7 * uz
        w[k * 3 + 2] = i2 * ux + i5 * uy + i8 * uz
      }
      for (let k = 0; k < m; k++) {
        const rk = rows[k]!
        const row = rowAt[rk]!
        const tk = ts[k]!
        const ux = us[k * 3]!, uy = us[k * 3 + 1]!, uz = us[k * 3 + 2]!
        for (let q = 0; q <= k; q++) {
          const rq = rows[q]!
          const other = rowAt[rq]!
          let val = ux * w[q * 3]! + uy * w[q * 3 + 1]! + uz * w[q * 3 + 2]!
          if (row.lin && other.lin) val += invMass * row.n.dot(other.n)
          a[rk * size + rq] += tk * ts[q]! * val
        }
      }
    }
    // ④a 驱动行与静摩擦行的柔度项：加在对角元上
    if (this.driveOn) {
      for (const d of this.drives) {
        for (const row of d.rows) if (row.index >= 0) a[row.index * size + row.index]! += row.soft
      }
    }
    if (this.stickOn && withContacts) {
      for (let p = 0; p < this.padCount; p++) {
        const pad = this.pads[p]!
        for (const row of [pad.t1, pad.t2, pad.yaw]) {
          if (row.index >= 0) a[row.index * size + row.index]! += row.soft
        }
      }
    }
    // ⑤ 两端都钉住的关节没有自由度：对角块置 I、右端置 0，μ = 0
    for (let j = 0; j < n; j++) {
      const joint = this.joints[j]!
      if (joint.parent.invMass !== 0 || joint.child.invMass !== 0) continue
      for (let i = 0; i < 3; i++) {
        for (let k = 0; k < 3; k++) a[(j * 3 + i) * size + j * 3 + k] = i === k ? 1 : 0
        rhs[j * 3 + i] = 0
      }
    }
    // ⑥ Cholesky（G = L·Lᵀ）解 G·μ = rhs。G 是半正定的（各体段的贡献都是外积之和），枢轴相对
    // 最大对角元过小只意味这一行与前面的行线性相关：一根体段的三个采样球共线地贴在同一个
    // 平面上时，第三条接触行就是前两条的线性组合。相关的行直接丢掉（μ = 0，不参与耦合），它
    // 要消的穿透已经由留下的行按同样的线性组合消掉。早先遇到这种行就整批停用接触，物体直接
    // 穿地（实测落地后每个子步都有人穿地，动能一直按自由落体涨）。
    if (size === 0) return true
    let scale = 0
    for (let i = 0; i < size; i++) scale = Math.max(scale, a[i * size + i]!)
    if (!(scale > 0)) return false
    const floor = 1e-8 * scale
    const dropped = this.dropped
    dropped.fill(0, 0, size)
    for (let i = 0; i < size; i++) {
      for (let j = 0; j < i; j++) {
        if (dropped[j]) {
          l[i * size + j] = 0
          continue
        }
        let sum = a[i * size + j]!
        for (let k = 0; k < j; k++) sum -= l[i * size + k]! * l[j * size + k]!
        l[i * size + j] = sum / l[j * size + j]!
      }
      let sum = a[i * size + i]!
      for (let k = 0; k < i; k++) sum -= l[i * size + k]! * l[i * size + k]!
      if (!(sum > floor)) {
        // 与前面的行线性相关（或数值已经坏了）：丢掉这一行
        dropped[i] = 1
        for (let j = 0; j < i; j++) l[i * size + j] = 0
        l[i * size + i] = 1
        rhs[i] = 0
        continue
      }
      l[i * size + i] = Math.sqrt(sum)
    }
    for (let i = 0; i < size; i++) {
      let sum = rhs[i]!
      for (let k = 0; k < i; k++) sum -= l[i * size + k]! * mu[k]!
      mu[i] = sum / l[i * size + i]!
    }
    for (let i = size - 1; i >= 0; i--) {
      let sum = mu[i]!
      for (let k = i + 1; k < size; k++) sum -= l[k * size + i]! * mu[k]!
      mu[i] = sum / l[i * size + i]!
    }
    return true
  }

  /**
   * 把位置级这一轮的冲量施加到各体段上（绕质心转，质心平移按逆质量）。
   *
   * 进速度的只有锚点对「预测间隙」的响应（mu0）；限位行的修正、以及限位行带出的锚点跟随
   * （muA − mu0）只挪位置，质心因此产生的线位移记在 tele 里，速度差分时减掉。
   *
   * 为什么要拆：限位行把子体段绕质心挪回限位，锚点会被带开一段 s，这段间隙若由锚点冲量
   * 去合，冲量是进速度的，等于把挪动量当成速度 s/h 加给相邻体段，每子步注入 ½·sᵀG⁻¹s/h²
   * 的动能（实测零重力髋后伸、膝停在过伸锁上时每子步 +2e-5 J）。拆开后挪动完全不产速度，
   * 位置级每子步的能量变化只剩 −½·ġᵀG⁻¹ġ。
   *
   * 施加时按行遍历（不用关联表）：位置级每轮要解两次，纯锚点那次会把关联表重建成只剩锚点。
   */
  private apply(): void {
    const { mu, muA, mu0, muFull, anchorRows, limitRows, contactRows, bodies } = this
    const keep = this.accKeep
    const tele = this.accTele
    keep.fill(0)
    tele.fill(0)
    const base = this.n * 3
    // 接触行：位置级只挪位置（把穿透推出去），不进速度
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = this.contacts[ci]!
      if (!c.active) continue
      const row = contactRows[c.normal]!
      const mt = muFull[row.index]!
      const a = row.a.spec.index * 6
      tele[a] = tele[a]! + row.n.x * mt
      tele[a + 1] = tele[a + 1]! + row.n.y * mt
      tele[a + 2] = tele[a + 2]! + row.n.z * mt
      tele[a + 3] = tele[a + 3]! + row.ua.x * mt
      tele[a + 4] = tele[a + 4]! + row.ua.y * mt
      tele[a + 5] = tele[a + 5]! + row.ua.z * mt
      const b = row.b
      if (b !== null) {
        const o = b.spec.index * 6
        tele[o] = tele[o]! - row.n.x * mt
        tele[o + 1] = tele[o + 1]! - row.n.y * mt
        tele[o + 2] = tele[o + 2]! - row.n.z * mt
        tele[o + 3] = tele[o + 3]! - row.ub.x * mt
        tele[o + 4] = tele[o + 4]! - row.ub.y * mt
        tele[o + 5] = tele[o + 5]! - row.ub.z * mt
      }
    }
    for (let r = 0; r < base; r++) {
      const row = anchorRows[r]!
      const mk = mu0[r]!
      const mt = muA[r]! - mk
      const a = row.a.spec.index * 6
      const b = row.b!.spec.index * 6
      keep[a] = keep[a]! + row.n.x * mk
      keep[a + 1] = keep[a + 1]! + row.n.y * mk
      keep[a + 2] = keep[a + 2]! + row.n.z * mk
      keep[a + 3] = keep[a + 3]! + row.ua.x * mk
      keep[a + 4] = keep[a + 4]! + row.ua.y * mk
      keep[a + 5] = keep[a + 5]! + row.ua.z * mk
      keep[b] = keep[b]! - row.n.x * mk
      keep[b + 1] = keep[b + 1]! - row.n.y * mk
      keep[b + 2] = keep[b + 2]! - row.n.z * mk
      keep[b + 3] = keep[b + 3]! - row.ub.x * mk
      keep[b + 4] = keep[b + 4]! - row.ub.y * mk
      keep[b + 5] = keep[b + 5]! - row.ub.z * mk
      tele[a] = tele[a]! + row.n.x * mt
      tele[a + 1] = tele[a + 1]! + row.n.y * mt
      tele[a + 2] = tele[a + 2]! + row.n.z * mt
      tele[a + 3] = tele[a + 3]! + row.ua.x * mt
      tele[a + 4] = tele[a + 4]! + row.ua.y * mt
      tele[a + 5] = tele[a + 5]! + row.ua.z * mt
      tele[b] = tele[b]! - row.n.x * mt
      tele[b + 1] = tele[b + 1]! - row.n.y * mt
      tele[b + 2] = tele[b + 2]! - row.n.z * mt
      tele[b + 3] = tele[b + 3]! - row.ub.x * mt
      tele[b + 4] = tele[b + 4]! - row.ub.y * mt
      tele[b + 5] = tele[b + 5]! - row.ub.z * mt
    }
    if (this.stickOn) {
      for (let p = 0; p < this.padCount; p++) {
        const pad = this.pads[p]!
        for (const row of [pad.t1, pad.t2, pad.yaw]) {
          if (row.index < 0) continue
          const m = mu[row.index]!
          const a = row.a.spec.index * 6
          if (row.lin) {
            tele[a] = tele[a]! + row.n.x * m
            tele[a + 1] = tele[a + 1]! + row.n.y * m
            tele[a + 2] = tele[a + 2]! + row.n.z * m
          }
          tele[a + 3] = tele[a + 3]! + row.ua.x * m
          tele[a + 4] = tele[a + 4]! + row.ua.y * m
          tele[a + 5] = tele[a + 5]! + row.ua.z * m
          const b = row.b
          if (b !== null) {
            const o = b.spec.index * 6
            if (row.lin) {
              tele[o] = tele[o]! - row.n.x * m
              tele[o + 1] = tele[o + 1]! - row.n.y * m
              tele[o + 2] = tele[o + 2]! - row.n.z * m
            }
            tele[o + 3] = tele[o + 3]! - row.ub.x * m
            tele[o + 4] = tele[o + 4]! - row.ub.y * m
            tele[o + 5] = tele[o + 5]! - row.ub.z * m
          }
        }
      }
    }
    for (let r = 0; r < this.rowCount; r++) {
      const row = limitRows[r]!
      if (row.index < 0) continue
      const m = mu[row.index]!
      const a = row.a.spec.index * 6
      const b = row.b!.spec.index * 6
      // 限位行是纯力矩行：只进角向累加器
      tele[a + 3] = tele[a + 3]! + row.n.x * m
      tele[a + 4] = tele[a + 4]! + row.n.y * m
      tele[a + 5] = tele[a + 5]! + row.n.z * m
      tele[b + 3] = tele[b + 3]! - row.n.x * m
      tele[b + 4] = tele[b + 4]! - row.n.y * m
      tele[b + 5] = tele[b + 5]! - row.n.z * m
    }
    // 记「进速度的那一份」这一轮消掉了多少锚点间隙：下一轮的右端要扣掉它，否则同一份修正会被
    // 施加两三遍（一个子步最多三轮，三轮之间存储的 v / w 不变）
    const dxc = this.dxc
    const dth = this.dth
    for (let bi = 0; bi < this.bodyCount; bi++) {
      const body = bodies[bi]!
      const o = bi * 6
      const k = body.pinned ? 0 : body.invMass
      dxc[bi * 3] = keep[o]! * k
      dxc[bi * 3 + 1] = keep[o + 1]! * k
      dxc[bi * 3 + 2] = keep[o + 2]! * k
      body.applyInvInertia(_v2.set(keep[o + 3]!, keep[o + 4]!, keep[o + 5]!), _v3)
      dth[bi * 3] = _v3.x
      dth[bi * 3 + 1] = _v3.y
      dth[bi * 3 + 2] = _v3.z
    }
    for (let j = 0; j < this.n; j++) {
      const joint = this.joints[j]!
      const ic = joint.child.spec.index * 3
      const ip = joint.parent.spec.index * 3
      _v1.copy(joint.spec.anchorChild).applyQuaternion(joint.child.d).sub(comOffset(joint.child, _v2))
      _v3.set(dth[ic]!, dth[ic + 1]!, dth[ic + 2]!).cross(_v1)
      _v4.copy(joint.spec.anchorParent).applyQuaternion(joint.parent.d).sub(comOffset(joint.parent, _v2))
      _v5.set(dth[ip]!, dth[ip + 1]!, dth[ip + 2]!).cross(_v4)
      this.anchorKeep[j * 3]! += dxc[ic]! + _v3.x - dxc[ip]! - _v5.x
      this.anchorKeep[j * 3 + 1]! += dxc[ic + 1]! + _v3.y - dxc[ip + 1]! - _v5.y
      this.anchorKeep[j * 3 + 2]! += dxc[ic + 2]! + _v3.z - dxc[ip + 2]! - _v5.z
    }
    for (let bi = 0; bi < this.bodyCount; bi++) {
      const body = bodies[bi]!
      if (body.pinned) continue
      const o = bi * 6
      _v1.set(keep[o]!, keep[o + 1]!, keep[o + 2]!)
      _v2.set(keep[o + 3]!, keep[o + 4]!, keep[o + 5]!)
      _v5.set(tele[o]!, tele[o + 1]!, tele[o + 2]!)
      _v6.set(tele[o + 3]!, tele[o + 4]!, tele[o + 5]!)
      body.applyInvInertia(_v2, _v2)
      body.applyInvInertia(_v6, _v6)
      body.x.addScaledVector(_v1, body.invMass)
      body.dw.add(_v2)
      rotate(body, _v2)
      body.x.addScaledVector(_v5, body.invMass)
      body.tele.addScaledVector(_v5, body.invMass)
      rotate(body, _v6)
    }
  }

  /** 把速度级的冲量施加到各体段上：质心速度按逆质量变，角速度按逆惯量变，原点速度跟着换算。 */
  private applyVelocity(): void {
    const { mu, anchorRows, limitRows, contactRows, bodies } = this
    const keep = this.accKeep
    keep.fill(0)
    const base = this.n * 3
    for (let ci = 0; ci < this.contactCount; ci++) {
      const c = this.contacts[ci]!
      const row = contactRows[c.normal]!
      if (row.index < 0) continue
      const m = mu[row.index]!
      const a = row.a.spec.index * 6
      keep[a] = keep[a]! + row.n.x * m
      keep[a + 1] = keep[a + 1]! + row.n.y * m
      keep[a + 2] = keep[a + 2]! + row.n.z * m
      keep[a + 3] = keep[a + 3]! + row.ua.x * m
      keep[a + 4] = keep[a + 4]! + row.ua.y * m
      keep[a + 5] = keep[a + 5]! + row.ua.z * m
      const b = row.b
      if (b !== null) {
        const o = b.spec.index * 6
        keep[o] = keep[o]! - row.n.x * m
        keep[o + 1] = keep[o + 1]! - row.n.y * m
        keep[o + 2] = keep[o + 2]! - row.n.z * m
        keep[o + 3] = keep[o + 3]! - row.ub.x * m
        keep[o + 4] = keep[o + 4]! - row.ub.y * m
        keep[o + 5] = keep[o + 5]! - row.ub.z * m
      }
    }
    for (let r = 0; r < base; r++) {
      const row = anchorRows[r]!
      const m = mu[r]!
      const a = row.a.spec.index * 6
      const b = row.b!.spec.index * 6
      keep[a] = keep[a]! + row.n.x * m
      keep[a + 1] = keep[a + 1]! + row.n.y * m
      keep[a + 2] = keep[a + 2]! + row.n.z * m
      keep[a + 3] = keep[a + 3]! + row.ua.x * m
      keep[a + 4] = keep[a + 4]! + row.ua.y * m
      keep[a + 5] = keep[a + 5]! + row.ua.z * m
      keep[b] = keep[b]! - row.n.x * m
      keep[b + 1] = keep[b + 1]! - row.n.y * m
      keep[b + 2] = keep[b + 2]! - row.n.z * m
      keep[b + 3] = keep[b + 3]! - row.ub.x * m
      keep[b + 4] = keep[b + 4]! - row.ub.y * m
      keep[b + 5] = keep[b + 5]! - row.ub.z * m
    }
    for (let r = 0; r < this.rowCount; r++) {
      const row = limitRows[r]!
      if (row.index < 0) continue
      const m = mu[row.index]!
      const a = row.a.spec.index * 6
      const b = row.b!.spec.index * 6
      keep[a + 3] = keep[a + 3]! + row.n.x * m
      keep[a + 4] = keep[a + 4]! + row.n.y * m
      keep[a + 5] = keep[a + 5]! + row.n.z * m
      keep[b + 3] = keep[b + 3]! - row.n.x * m
      keep[b + 4] = keep[b + 4]! - row.n.y * m
      keep[b + 5] = keep[b + 5]! - row.n.z * m
    }
    if (this.stickOn) {
      for (let p = 0; p < this.padCount; p++) {
        const pad = this.pads[p]!
        for (const row of [pad.t1, pad.t2, pad.yaw]) {
          if (row.index < 0) continue
          const m = mu[row.index]!
          const a = row.a.spec.index * 6
          if (row.lin) {
            keep[a] = keep[a]! + row.n.x * m
            keep[a + 1] = keep[a + 1]! + row.n.y * m
            keep[a + 2] = keep[a + 2]! + row.n.z * m
          }
          keep[a + 3] = keep[a + 3]! + row.ua.x * m
          keep[a + 4] = keep[a + 4]! + row.ua.y * m
          keep[a + 5] = keep[a + 5]! + row.ua.z * m
          const b = row.b
          if (b !== null) {
            const o = b.spec.index * 6
            if (row.lin) {
              keep[o] = keep[o]! - row.n.x * m
              keep[o + 1] = keep[o + 1]! - row.n.y * m
              keep[o + 2] = keep[o + 2]! - row.n.z * m
            }
            keep[o + 3] = keep[o + 3]! - row.ub.x * m
            keep[o + 4] = keep[o + 4]! - row.ub.y * m
            keep[o + 5] = keep[o + 5]! - row.ub.z * m
          }
        }
      }
    }
    if (this.driveOn) {
      for (const d of this.drives) {
        if (d.saturated) continue
        let sq = 0
        for (const row of d.rows) {
          if (row.index < 0) continue
          const m = mu[row.index]!
          sq += m * m
          const a = row.a.spec.index * 6
          // 关节驱动是纯力偶（两个体段各得一个大小相等、方向相反的角冲量），没有线冲量；根驱动是
          // 过质心的力。早先两类行都往线冲量里加 n·m，等于每个子步给体段一对方向相反的假推力，
          // 髋驱动 40 N·m 时骨盆每秒被推走 3 m/s，站立一开机就炸。
          if (row.lin) {
            keep[a] = keep[a]! + row.n.x * m
            keep[a + 1] = keep[a + 1]! + row.n.y * m
            keep[a + 2] = keep[a + 2]! + row.n.z * m
          }
          keep[a + 3] = keep[a + 3]! + row.ua.x * m
          keep[a + 4] = keep[a + 4]! + row.ua.y * m
          keep[a + 5] = keep[a + 5]! + row.ua.z * m
          const b = row.b
          if (b !== null) {
            const o = b.spec.index * 6
            if (row.lin) {
              keep[o] = keep[o]! - row.n.x * m
              keep[o + 1] = keep[o + 1]! - row.n.y * m
              keep[o + 2] = keep[o + 2]! - row.n.z * m
            }
            keep[o + 3] = keep[o + 3]! - row.ub.x * m
            keep[o + 4] = keep[o + 4]! - row.ub.y * m
            keep[o + 5] = keep[o + 5]! - row.ub.z * m
          }
        }
        d.lastLoad = Math.sqrt(sq) / this.h
      }
    }
    for (let bi = 0; bi < this.bodyCount; bi++) {
      const body = bodies[bi]!
      if (body.pinned) continue
      const o = bi * 6
      _v1.set(keep[o]!, keep[o + 1]!, keep[o + 2]!)
      _v2.set(keep[o + 3]!, keep[o + 4]!, keep[o + 5]!)
      // 质心速度变化 = 冲量 / 质量；角速度变化 = I⁻¹·角冲量；原点速度 = 质心速度 − ω × c
      _v4.copy(body.applyInvInertia(_v2, _v3))
      body.w.add(_v4)
      body.v.addScaledVector(_v1, body.invMass).sub(_v3.crossVectors(_v4, comOffset(body, _c)))
    }
  }
}

/** 引擎运行期的计数（诊断与门禁用）。 */
export interface EngineStats {
  /** 线性求解失败次数；正常恒为 0。 */
  failures: number
  /** 主动集轮数累计。 */
  rounds: number
  /** 被安全上限截断的线速度 / 角速度次数；正常人体运动恒为 0。 */
  clampedLinear: number
  clampedAngular: number
  /** 最近一次 step 里检测到的接触数（位置级与速度级里多的那个）。 */
  contacts: number
  /** 最近一次 step 里位置级检测到的最大穿深（米，预测位置下的，未修正）。 */
  maxPenetration: number
  /** 最近一次 step 的最后一个子步里，带静摩擦行的接触数。 */
  stick: number
}

/** 接触读数（测试与诊断用）。 */
export interface ContactReading {
  a: string
  /** 负侧体段名；null 表示静态世界。 */
  b: string | null
  /** 带符号间隙（米，负 = 穿透）。 */
  gap: number
  point: [number, number, number]
  normal: [number, number, number]
}

export class Engine {
  readonly bodies: EngineBody[]
  readonly joints: EngineJoint[]
  readonly gravity = new THREE.Vector3(0, -9.81, 0)
  /** 关节相对角速度的阻尼率（1/s）。 */
  jointDamping = 8
  /** 整体线阻尼 / 角阻尼（1/s）。 */
  linearDamping = 0.02
  angularDamping = 0.05
  /** 静态碰撞体（地面、斜面、盒、竖直圆柱）；空 = 不检测接触。 */
  readonly colliders: StaticCollider[] = []
  /** 库仑摩擦系数（静摩擦与动摩擦取同一个值）。 */
  friction = 0.6
  /** 是否检测体段之间的自碰撞（关掉后只剩与静态碰撞体的接触）。 */
  selfCollision = true
  /**
   * 舒适度场（009 的舒适度进求解；默认 null = 关）。打开后有解剖限位的关节在限位利用率超过
   * `start` 时会多一条朝限位内侧的软恢复行，与意图驱动同一套求解器，受接触与力矩上限取舍。
   */
  comfort: ComfortField | null = null
  readonly stats: EngineStats = { failures: 0, rounds: 0, clampedLinear: 0, clampedAngular: 0, contacts: 0, maxPenetration: 0, stick: 0 }
  private readonly system: ConstraintSystem

  constructor(readonly model: EngineModel) {
    this.bodies = model.bodies.map((s) => new EngineBody(s))
    this.joints = model.joints.map((s) => ({ spec: s, parent: this.bodies[s.parent]!, child: this.bodies[s.child]! }))
    this.system = new ConstraintSystem(this.bodies, this.joints, this.colliders)
  }

  /**
   * 设置驱动（M3 起）：关节目标按关节下标给（null = 不驱动），根目标给骨盆质心的世界系位置与
   * 支撑体段名。目标对象按引用持有，之后改 target 就是改意图（平衡控制器每帧挪根目标）。
   */
  setDrive(joints: readonly (JointDrive | null)[], root: RootDrive | null, anchors: readonly BodyAnchor[] = []): void {
    this.rootDrive = root
    this.system.setDrives(joints, root, this.bodies[this.model.bodies.findIndex((b) => b.parent === -1)]!, anchors)
  }

  /** 地面接触反力的压力中心（世界系；当前子步没有地面接触时为 null）。 */
  groundCenterOfPressure(out = new THREE.Vector3()): THREE.Vector3 | null {
    return this.system.centerOfPressure(out) ? out : null
  }

  /** 最近一次检测到的接触（间隙为检测时刻的值）。 */
  contacts(): ContactReading[] {
    const out: ContactReading[] = []
    const sys = this.system
    for (let i = 0; i < sys.contactCount; i++) {
      const c = sys.contacts[i]!
      out.push({ a: c.a.spec.name, b: c.b === null ? null : c.b.spec.name, gap: c.gap, point: [c.point.x, c.point.y, c.point.z], normal: [c.n.x, c.n.y, c.n.z] })
    }
    return out
  }

  /** 全部刚体回到绑定姿态、速度清零（同时清掉接触 / 驱动的缓存状态）。 */
  reset(): void {
    this.system.clearTransient()
    this.rootDrive = null
    for (const b of this.bodies) {
      b.x.copy(b.spec.origin)
      b.d.identity()
      b.v.set(0, 0, 0)
      b.w.set(0, 0, 0)
      b.xPrev.copy(b.x)
      b.dPrev.copy(b.d)
    }
  }

  joint(name: string): EngineJoint {
    const j = this.joints.find((x) => x.spec.name === name)
    if (j === undefined) throw new Error(`引擎无关节 ${name}`)
    return j
  }

  body(name: string): EngineBody {
    const b = this.bodies.find((x) => x.spec.name === name)
    if (b === undefined) throw new Error(`引擎无体段 ${name}`)
    return b
  }

  /** 推进 dt 秒，分 substeps 个子步（每子步一次积分加一次约束投影）。 */
  step(dt: number, substeps = 16): void {
    const h = dt / substeps
    this.system.h = h
    this.system.friction = this.friction
    this.system.selfCollision = this.selfCollision
    this.system.comfort = this.comfort
    this.system.maxPenetration = 0
    let contacts = 0
    for (let s = 0; s < substeps; s++) {
      for (const b of this.bodies) {
        b.xPrev.copy(b.x)
        b.dPrev.copy(b.d)
        b.dw.set(0, 0, 0)
        b.tele.set(0, 0, 0)
        if (b.pinned) continue
        b.v.addScaledVector(this.gravity, h)
        // 自由运动：质心按当前质心速度直走，刚体绕质心转，原点由质心反推。
        //
        // 质心位移必须恰好是 v_com·h。早先写的是「原点按 v·h 直走 + 加一个向心矢高 h²·a」，二阶上
        // 让质心每子步多走 −½h²·ω×(ω×c)：质心位置差分出来的速度因此每子步多 −½h·ω×(ω×c)，
        // 每子步对质心做功 m·v_com·½h·ω×(ω×c)，折算成每秒 O(1)，与步长无关。脚在落地瞬间转到
        // 70rad/s 时，这一项是每个子步 +0.4J（两只脚合计 +0.8J），整个能量账就崩了。
        const speed = b.w.length()
        _v1.copy(b.spec.com).applyQuaternion(b.d)
        _v2.copy(b.w).cross(_v1).add(b.v)
        if (speed > 1e-12) b.d.premultiply(_dq.setFromAxisAngle(_v3.copy(b.w).divideScalar(speed), speed * h)).normalize()
        b.x.add(_v1).addScaledVector(_v2, h).sub(_v4.copy(b.spec.com).applyQuaternion(b.d))
      }
      this.system.beginSubstep()
      this.system.solve()
      for (const b of this.bodies) {
        if (b.pinned) continue
        b.w.addScaledVector(b.dw, 1 / h)
        // 质心速度 = 质心位置差分，扣掉「只挪位置」那一份给质心的线位移；原点速度 = 质心速度 − ω × c。
        // 不能从原点位置差分推：约束是绕质心转体段的，原点跟着挪，原点差分里多一项 ω₀ × Δc
        // （角速度乘约束给的转角），脚在落地瞬间每个子步因此多出 0.25 到 3 m/s 的假速度。
        _v1.copy(b.spec.com).applyQuaternion(b.d)
        _v2.copy(b.spec.com).applyQuaternion(b.dPrev)
        _v3.subVectors(b.x, b.xPrev).add(_v1).sub(_v2).sub(b.tele).divideScalar(h)
        b.v.copy(_v3).sub(_v1.crossVectors(b.w, _v1))
        gyroscopic(b, h)
      }
      contacts = Math.max(contacts, this.system.contactCount)
      this.system.solveVelocity()
      contacts = Math.max(contacts, this.system.contactCount)
      this.damp(h)
      this.clampSpeeds()
    }
    this.stats.failures = this.system.failures
    this.stats.rounds = this.system.rounds
    this.stats.contacts = contacts
    this.stats.stick = this.system.stickCount
    this.stats.maxPenetration = this.system.maxPenetration
  }

  /** 速度级阻尼：关节相对角速度 + 整体线 / 角阻尼。 */
  private damp(h: number): void {
    if (this.jointDamping > 0) {
      for (const j of this.joints) {
        const p = j.parent
        const c = j.child
        _v1.subVectors(c.w, p.w)
        for (const axis of WORLD_AXES) {
          const w = p.angularInvMass(axis) + c.angularInvMass(axis)
          if (w < 1e-12) continue
          const lambda = (this.jointDamping * h * _v1.dot(axis)) / w
          // 状态量存的是原点速度，只改 w 不改 v 等于把「ω × 质心偏移」凭空灌进 / 抽走线动量，
          // 实测单脚站立 4 秒水平动量涨到 12 kg·m/s、质心漂 0.6m；纯力偶必须保持各自质心速度不变。
          const dc = c.applyInvInertia(axis, _v2).multiplyScalar(-lambda)
          c.w.add(dc)
          c.v.sub(_v4.crossVectors(dc, comOffset(c, _v5)))
          const dp = p.applyInvInertia(axis, _v3).multiplyScalar(lambda)
          p.w.add(dp)
          p.v.sub(_v4.crossVectors(dp, comOffset(p, _v5)))
        }
      }
    }
    const lin = 1 / (1 + this.linearDamping * h)
    const ang = 1 / (1 + this.angularDamping * h)
    for (const b of this.bodies) {
      if (b.pinned) continue
      // 线阻尼作用在质心速度上（v 是原点速度，直接乘 v 而不同步改 w 会改变质心速度）；
      // 角阻尼缩放 w 后把原点速度换算回去，保持质心速度只受线阻尼影响。
      _v1.copy(b.w).cross(comOffset(b, _c)).add(b.v)
      b.w.multiplyScalar(ang)
      _v2.crossVectors(b.w, comOffset(b, _c))
      b.v.copy(_v1).multiplyScalar(lin).sub(_v2)
    }
  }

  /** 速度安全上限（数值兜底，只截不弹；触发次数记在 stats 里）。 */
  private clampSpeeds(): void {
    for (const b of this.bodies) {
      if (b.pinned) continue
      const speed = b.w.length()
      if (speed > W_MAX) {
        b.w.multiplyScalar(W_MAX / speed)
        this.stats.clampedAngular++
      }
      const vc = _v2.crossVectors(b.w, comOffset(b, _v1)).add(b.v)
      const v = vc.length()
      if (v > V_MAX) {
        vc.multiplyScalar(V_MAX / v)
        b.v.copy(vc).sub(_v3.crossVectors(b.w, comOffset(b, _v1)))
        this.stats.clampedLinear++
      }
    }
  }

  /** 最近一个子步里读到的限位违反量（诊断用）：关节名、绕哪根世界轴、要回转多少弧度。 */
  limitRows(): { joint: string; axis: [number, number, number]; violation: number }[] {
    const out: { joint: string; axis: [number, number, number]; violation: number }[] = []
    for (let r = 0; r < this.system.rowCount; r++) {
      const row = this.system.limitRows[r]!
      out.push({ joint: this.joints[row.joint]!.spec.name, axis: [row.n.x, row.n.y, row.n.z], violation: row.violation })
    }
    return out
  }

  /** 全部状态摊平成数（确定性对拍用）。 */
  snapshot(): number[] {
    const out: number[] = []
    for (const b of this.bodies) out.push(b.x.x, b.x.y, b.x.z, b.d.x, b.d.y, b.d.z, b.d.w, b.v.x, b.v.y, b.v.z, b.w.x, b.w.y, b.w.z)
    return out
  }

  /** 根驱动（骨盆质心的目标位置）；setDrive 之后按引用持有，平衡控制器每帧改它的 target。 */
  rootDrive: RootDrive | null = null

  /** 根体段（骨盆）。 */
  rootBody(): EngineBody {
    return this.bodies.find((b) => b.spec.parent === -1)!
  }

  /** 最近一个子步各驱动的输出（关节名 → 力矩 N·m；根驱动合并记为 'root' → 合力 N）。 */
  driveLoads(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const d of this.system.activeDrives()) {
      if (d.mode === 'comfort') continue
      const name = d.mode === 'joint' ? this.joints[d.joint]!.spec.name : (d.mode === 'rootOrient' ? 'rootOrient' : 'root')
      out[name] = (out[name] ?? 0) + d.lastLoad
    }
    return out
  }

  /** 全身质心速度（世界系）。 */
  centerOfMassVelocity(out = new THREE.Vector3()): THREE.Vector3 {
    out.set(0, 0, 0)
    for (const b of this.bodies) {
      const vc = _v2.crossVectors(b.w, comOffset(b, _v1)).add(b.v)
      out.addScaledVector(vc, b.spec.mass)
    }
    return out.divideScalar(this.model.totalMass)
  }

  /** 全身质心（世界系）。 */
  centerOfMass(out = new THREE.Vector3()): THREE.Vector3 {
    out.set(0, 0, 0)
    for (const b of this.bodies) out.addScaledVector(b.com(_v1), b.spec.mass)
    return out.divideScalar(this.model.totalMass)
  }
}
