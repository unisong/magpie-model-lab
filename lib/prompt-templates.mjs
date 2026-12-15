export const DEFAULT_PELICAN_PROMPT = '请生成一个“鹈鹕骑自行车”的循环动画。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。画面应让人清楚看出鹈鹕正在骑自行车，并有连续的骑行动作。只返回 HTML，不要 Markdown 代码围栏或解释。';

export const PROMPT_TEMPLATES = Object.freeze([
  Object.freeze({
    id: "pelican-bicycle",
    name: "鹈鹕骑自行车（默认）",
    shortLabel: "默认",
    capability: "空间造型、骨骼连杆与循环骑行动作",
    prompt: DEFAULT_PELICAN_PROMPT,
  }),
  Object.freeze({
    id: "mechanical-escapement",
    name: "透明机械表擒纵机构",
    shortLabel: "机械擒纵",
    capability: "精密几何齿轮啮合、擒纵叉脉冲时序与同心指针传动",
    prompt: "请生成一个“透明镂空机械表擒纵机构”的循环动画。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。画面需清楚呈现发条盒、多级啮合齿轮（齿形真实咬合且转向相反）、擒纵轮与锚式擒纵叉的间歇锁止脉冲动作、往复摆动的游丝摆轮，以及随节拍同步走动的时分秒指针，并配以金属拉丝与红宝石轴承质感。只返回 HTML，不要 Markdown 代码围栏或解释。",
  }),
  Object.freeze({
    id: "fluid-terrarium",
    name: "玻璃生态瓶与重力水珠",
    shortLabel: "物理生态瓶",
    capability: "2D 水珠物理碰撞滑落、植物摆动与玻璃折射光影层次",
    prompt: "请生成一个“玻璃微缩生态瓶与冷凝水珠物理模拟”的循环互动动画。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。画面需包含透明圆润玻璃瓶、分层土壤与苔藓蕨类微风摆动、顶部冷凝并沿弧形瓶壁受重力滑落/合并滴落的 2D 物理水珠、玻璃高光与水面涟漪，并支持鼠标或指针轻晃瓶身改变重力方向。只返回 HTML，不要 Markdown 代码围栏或解释。",
  }),
  Object.freeze({
    id: "isometric-traffic",
    name: "等距微缩城市交通路口",
    shortLabel: "等距交通",
    capability: "2.5D 等距投影遮挡排序、红绿灯状态机与多车避障调度",
    prompt: "请生成一个“等距视角（Isometric 2.5D）微缩城市十字路口交通调度”的循环动画。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。画面需包含正确的等距投影建筑与树木遮挡排序、四向红绿灯按真实相位循环切换、多辆不同车型的车辆在红灯前自动排队停车、绿灯时顺畅直行或转弯且互不穿模碰撞，以及斑马线行人过街与微缩街灯氛围。只返回 HTML，不要 Markdown 代码围栏或解释。",
  }),
  Object.freeze({
    id: "sorting-symphony",
    name: "四算法排序竞速仪表盘",
    shortLabel: "排序竞速",
    capability: "经典排序算法实现、实时指针高亮与多面板数据仪表 UI",
    prompt: "请生成一个“四算法排序竞速实时可视化仪表盘”的自动循环动画页面。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。页面需以 2×2 清晰面板同时对完全相同的初始数组运行快速排序、归并排序、堆排序与希尔排序，实时高亮当前比较与交换的元素、显示各自比较次数/交换次数/完成状态，并在全部完成后自动切换随机、近乎有序、逆序数据循环演示，同时提供速度调节与立即洗牌按钮。只返回 HTML，不要 Markdown 代码围栏或解释。",
  }),
  Object.freeze({
    id: "solar-orrery",
    name: "复古黄铜太阳系仪",
    shortLabel: "太阳系仪",
    capability: "地月日多级轨道层级变换、轨迹绘制与天体遥测面板",
    prompt: "请生成一个“复古黄铜天文台太阳系仪（Orrery）”的循环动画。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。画面需呈现实心发光太阳、水金地火木土六颗行星按不同角速度沿椭圆轨道公转、月球围绕地球公转与土星环细节、精细刻度的黄铜星盘底座与轨道尾迹，并在角落自动轮播展示当前焦点行星的轨道周期、偏心率与实时相位角。只返回 HTML，不要 Markdown 代码围栏或解释。",
  }),
  Object.freeze({
    id: "neon-rain-reflection",
    name: "霓虹雨夜街景与水面反射",
    shortLabel: "霓虹雨夜",
    capability: "透视街景构图、Canvas 动态着色与积水涟漪实时倒影",
    prompt: "请生成一个“赛博霓虹雨夜小巷与湿润地面水面反射”的循环动画。输出一个完整的、保存为 .html 后可离线打开的单文件 HTML。使用内联 CSS、JavaScript，以及 SVG 或 Canvas；不要依赖外部图片、字体、CDN、库或网络。画面需以单点透视构图呈现深色雨夜小巷、闪烁明灭的中文与图形霓虹招牌、持续飘落的斜向雨丝与空气雾气光晕，以及前景积水路面上随雨滴涟漪实时波动扭曲的彩色霓虹倒影。只返回 HTML，不要 Markdown 代码围栏或解释。",
  }),
]);

export const PROMPT_TEMPLATE_CHOICES = Object.freeze(
  PROMPT_TEMPLATES.map(template => Object.freeze([template.id, template.name])),
);

export function findPromptTemplate(id) {
  return PROMPT_TEMPLATES.find(template => template.id === id) || null;
}

export function matchPromptTemplate(prompt, defaultPrompt = DEFAULT_PELICAN_PROMPT) {
  if (typeof prompt !== "string") return null;
  if (prompt === defaultPrompt) return PROMPT_TEMPLATES[0];
  return PROMPT_TEMPLATES.find(template => template.prompt === prompt) || null;
}
