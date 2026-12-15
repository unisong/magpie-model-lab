import { CANDY_PROMPT, CANDY_VERSION, classifyCandy } from './candy.mjs';
import { identityHash } from './targets.mjs';

const invalid = message => Object.assign(new Error(message), { status: 400 });
const TRIPLE_BOX_PROMPT = `桌上有甲、乙、丙三个不透明盒子，里面装有外观与手感完全相同、仅颜色不同的糖果。
甲盒：红色 8 颗、蓝色 6 颗、黄色 5 颗（共 19 颗）；
乙盒：红色 5 颗、蓝色 9 颗、黄色 6 颗（共 20 颗）；
丙盒：红色 7 颗、蓝色 5 颗、黄色 8 颗（共 20 颗）。
每次你可以自由指定从哪个盒子里摸出 1 颗糖果，摸出前看不到颜色，摸出后可以看到颜色并据此决定下一次从哪个盒子摸。取出的糖果不放回。
要保证手中存在来自两个不同盒子的两颗糖果，且这两颗糖果一红一蓝（即一盒出红、另一盒出蓝），在最优策略下，最少需要预先允许摸出多少颗糖果？
请给出能保证成功的策略，并说明为什么更少在最坏情况下无法保证。不使用工具或联网。
回答最后另起一行，严格使用阿拉伯数字填写：最终答案：N`;

const GROUPED_LOCKS_PROMPT = `有 6 把不同的钥匙（编号为 A1、A2、B1、B2、C1、C2，分属 A、B、C 三组，每组 2 把）和 6 个不同的宝箱（1 号至 6 号），每把钥匙恰好对应唯一一个宝箱。
每次你可以任选一把钥匙插入任一个宝箱测试，宝箱的指示灯会给出三种反馈之一：
- 绿灯：这把钥匙正是该宝箱对应的钥匙；
- 黄灯：这把钥匙不是该宝箱的钥匙，但它与该宝箱真正对应的钥匙属于同一字母组（例如真钥匙是 A2，试 A1 会亮黄灯）；
- 红灯：这把钥匙与该宝箱真正对应的钥匙不属于同一字母组。
你可以根据每次测试的灯光反馈动态决定下一次测试哪把钥匙和哪个宝箱。若只需百分之百唯一确定全部 6 个宝箱各自对应哪把钥匙（一旦逻辑上唯一确定即可停止，不必让每个宝箱都亮绿灯），在最优策略下，最坏情况最少需要测试多少次？
请给出能保证成功的策略，并说明为什么更少次无法保证。不使用工具或联网。
回答最后另起一行，严格使用阿拉伯数字填写：最终答案：N`;

const RING_LAMP_PROMPT = `11 盏灯按顺时针编号 1 至 11 围成一圈（1 号与 11 号相邻），初始全部熄灭。
每次操作你可以任选一盏灯按下它的开关，这会使该灯以及与它左右紧邻的两盏灯（共 3 盏连续的灯）同时翻转状态（亮变灭、灭变亮）。
要使最终恰好只有 1 号灯亮着、其余 2 号至 11 号灯全部熄灭，最少需要按多少次开关？
请给出具体按键方案并严格证明为什么不存在更少次数的方案。不使用工具或联网。
回答最后另起一行，严格使用阿拉伯数字填写：最终答案：N`;

const suites = [
  { id: 'shape-choice', version: '1', name: '原糖果题', questions: [
    { id: 'shape-choice', name: '可选形状的糖果', capability: '双形状自适应摸取最坏情况博弈', prompt: CANDY_PROMPT, expected: 21, graderId: 'exact-number', graderVersion: '1' },
  ] },
  { id: 'logic-variants', version: '1', name: '防背题推理变体', questions: [
    { id: 'triple-box-pairing', name: '三盒盲抽异色配对', capability: '自适应最坏情况博弈与二次换盒策略', prompt: TRIPLE_BOX_PROMPT, expected: 19, graderId: 'exact-number', graderVersion: '1' },
    { id: 'grouped-key-locks', name: '分组钥匙配对六锁', capability: '三态反馈信息论下界与排除推理', prompt: GROUPED_LOCKS_PROMPT, expected: 9, graderId: 'exact-number', graderVersion: '1' },
    { id: 'ring-lamp-toggle', name: '十一环灯单灯点亮', capability: '环形联动模 2 线性不变量与最少步数构造', prompt: RING_LAMP_PROMPT, expected: 7, graderId: 'exact-number', graderVersion: '1' },
  ] },
];
const findSuite = (id, version) => suites.find(suite => suite.id === id && suite.version === version);
export const suiteCatalog = () => suites.map(({ id, version, name, questions }) => ({ id, version, name, questions: questions.map(({ id, name }) => ({ id, name })) }));
export const suiteQuestionDetails = () => suites.map(({ id, version, name, questions }) => ({
  id, version, name, questions: questions.map(({ id, name, capability, prompt, expected }) => ({ id, name, capability: capability || '', prompt, expected })),
}));
export function taskVersion(task) {
  return task?.suiteId === 'shape-choice' && task?.suiteVersion === '1' && task?.questionId === 'shape-choice'
    ? CANDY_VERSION
    : `${task.suiteId}:${task.questionId}:v${task.suiteVersion}`;
}
export function taskFor(suiteId, suiteVersion, questionId) {
  if (suiteId === 'reasoning-basics') throw invalid('基础推理三题已移除，仅支持原糖果题；旧记录仍可查看');
  const question = findSuite(suiteId, suiteVersion)?.questions.find(item => item.id === questionId);
  if (!question) throw invalid('原题集或题目版本不可用');
  return { suiteId, suiteVersion, questionId, questionHash: identityHash(question.prompt), graderId: question.graderId, graderVersion: question.graderVersion,
    prompt: question.prompt, expected: question.expected };
}
export function validateTask(task) {
  const keys = ['suiteId', 'suiteVersion', 'questionId', 'questionHash', 'graderId', 'graderVersion', 'prompt', 'expected', 'options'];
  if (!task || typeof task !== 'object' || Array.isArray(task) || Object.keys(task).some(key => !keys.includes(key)) ||
    !['suiteId', 'suiteVersion', 'questionId', 'graderId', 'graderVersion'].every(key => typeof task[key] === 'string' && task[key].length > 0 && task[key].length <= 120) ||
    !/^[a-f0-9]{64}$/.test(task.questionHash || '') || typeof task.prompt !== 'string' || !task.prompt.trim() || task.prompt.length > 12000 || identityHash(task.prompt) !== task.questionHash ||
    !(Number.isFinite(task.expected) || typeof task.expected === 'string' && task.expected.length > 0 && task.expected.length <= 40) ||
    task.options != null && (!Array.isArray(task.options) || task.options.length < 1 || task.options.length > 20 || task.options.some(x => typeof x !== 'string' || !x || x.length > 40))) throw invalid('题目快照格式无效');
  return structuredClone(task);
}
export function assertTaskAvailable(task) {
  validateTask(task);
  const supported = taskFor(task.suiteId, task.suiteVersion, task.questionId);
  if (task.graderId !== supported.graderId || task.graderVersion !== supported.graderVersion || task.questionHash !== supported.questionHash ||
    JSON.stringify(task.expected) !== JSON.stringify(supported.expected) || JSON.stringify(task.options || []) !== JSON.stringify(supported.options || [])) throw invalid('原题目或判分器版本依赖不兼容，不能替换为当前题目');
  return structuredClone(task);
}
export function selectTasks(input) {
  if (!input) return [taskFor('shape-choice', '1', 'shape-choice')];
  if (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['id', 'version', 'questionIds'].includes(key))) throw invalid('题集选择格式无效');
  const suite = findSuite(input.id, input.version);
  if (!suite) throw invalid('题集版本不可用');
  const ids = input.questionIds || suite.questions.map(q => q.id);
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !suite.questions.some(q => q.id === id))) throw invalid('题目选择无效或重复');
  return ids.map(id => taskFor(suite.id, suite.version, id));
}
export function readGrade(run) {
  return run.grade || (run.kind === 'candy' && run.candy ? { verdict: run.candy.verdict, answer: run.candy.answer ?? null, expected: run.candy.expected ?? null } : null);
}
export function gradeTask(task, content, finishReason) {
  assertTaskAvailable(task);
  const result = classifyCandy(content, finishReason, { expected: task.expected, version: taskVersion(task) });
  return { ...result, grade: { verdict: result.candy.verdict, answer: result.candy.answer, expected: result.candy.expected } };
}
