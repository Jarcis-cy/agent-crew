import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const defaults = { basic: 'off', standard: 'medium', critical: 'high' };
const keys = (obj, allowed, where) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${where} 必须是对象`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw new Error(`${where} 含未知字段 ${k}`);
};
const list = (value, where, model = false) => {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v || v.trim() !== v || (model && (!/^[^/\s:]+\/[^\s]+$/.test(v))))) throw new Error(`${where} 必须是有效字符串数组${model ? '，模型格式为 provider/model' : ''}`);
  if (new Set(value).size !== value.length) throw new Error(`${where} 不能重复`);
  return value;
};
export function readConfig(cwd) {
  let text;
  try { text = readFileSync(join(cwd, '.team', 'model-routing.json'), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`读取选模配置失败：${e.code ?? '错误'}`); }
  let c;
  try { c = JSON.parse(text); } catch { throw new Error('选模配置不是有效 JSON'); }
  keys(c, ['tiers', 'deny', 'prefer'], '配置');
  keys(c.tiers, Object.keys(defaults), 'tiers');
  for (const tier of Object.keys(defaults)) {
    keys(c.tiers[tier], ['candidates', 'minimumThinking'], `tiers.${tier}`);
    list(c.tiers[tier].candidates, `tiers.${tier}.candidates`, true);
    if (!c.tiers[tier].candidates.length) throw new Error(`tiers.${tier}.candidates 不能为空`);
    const min = c.tiers[tier].minimumThinking ?? defaults[tier];
    if (!levels.includes(min)) throw new Error(`tiers.${tier}.minimumThinking 无效`);
  }
  for (const group of ['deny', 'prefer']) {
    if (c[group] === undefined) continue;
    keys(c[group], ['providers', 'models'], group);
    if (c[group].providers !== undefined) list(c[group].providers, `${group}.providers`);
    if (c[group].models !== undefined) list(c[group].models, `${group}.models`, true);
  }
  return c;
}

export function selectModel(config, tier, registry, supported) {
  const cfg = config.tiers[tier];
  const available = registry.getAvailable().filter(m => m.api !== 'pi-virtual');
  const map = new Map(available.map(m => [`${m.provider}/${m.id}`, m]));
  const present = cfg.candidates.filter(id => map.has(id));
  if (!present.length) throw new Error('无可用模型：该档候选中没有已认证的实体聊天模型');
  const deny = config.deny ?? {};
  const allowed = present.filter(id => !(deny.models ?? []).includes(id) && !(deny.providers ?? []).includes(map.get(id).provider));
  if (!allowed.length) throw new Error('规则筛除：该档可用候选全部被禁用');
  const min = levels.indexOf(cfg.minimumThinking ?? defaults[tier]);
  const eligible = allowed.flatMap(id => {
    const model = map.get(id);
    const level = supported(model).filter(x => levels.indexOf(x) >= min).sort((a, b) => levels.indexOf(a) - levels.indexOf(b))[0];
    return level ? [{ id, model, level }] : [];
  });
  if (!eligible.length) throw new Error('思考强度不够：该档允许的模型均未达到下限');
  const prefer = config.prefer ?? {};
  const rank = x => {
    const model = (prefer.models ?? []).indexOf(x.id);
    const provider = (prefer.providers ?? []).indexOf(x.model.provider);
    return model >= 0 ? [0, model] : provider >= 0 ? [1, provider] : [2, 0];
  };
  eligible.sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1]; });
  // Pi first treats the whole reference as a model ID, before parsing the thinking suffix.
  const all = registry.getAll();
  const selected = eligible.find(x => !all.some(m => (m.provider === x.model.provider && m.id === `${x.model.id}:${x.level}`) || m.id === `${x.id}:${x.level}`));
  if (!selected) throw new Error('模型引用冲突：思考强度后缀会被 Pi 当作模型名');
  return `${selected.id}:${selected.level}`;
}

export function makeHandler(supported, root) {
  return async (event, ctx) => {
    if (event.toolName !== 'Agent') return;
    if (typeof root !== 'string' || !isAbsolute(root)) return { block: true, reason: '选模接入需要绝对项目根目录 CREW_ROUTING_ROOT' };
    let config;
    try { config = readConfig(root); }
    catch (e) { return { block: true, reason: `选模配置错误：${e.message}` }; }
    if (!config) return { block: true, reason: '绑定项目缺少 .team/model-routing.json，停止派发' };
    const input = event.input;
    if (input.resume?.trim()) return { block: true, reason: '启用选模时无法核对既有会话的实际供应商，禁止续跑' };
    const requested = input.model;
    if (typeof requested !== 'string' || !/^crew:(basic|standard|critical)$/.test(requested)) return { block: true, reason: '启用选模后，新派发必须指定 crew:basic、crew:standard 或 crew:critical' };
    try {
      const result = await ctx.modelRegistry.refresh({ allowNetwork: false });
      if (result?.aborted || result?.errors?.size || ctx.modelRegistry.getError()) return { block: true, reason: '离线刷新 Pi 模型注册表失败，停止派发' };
    } catch { return { block: true, reason: '离线刷新 Pi 模型注册表失败，停止派发' }; }
    try { input.model = selectModel(config, requested.slice(5), ctx.modelRegistry, supported); }
    catch (e) { return { block: true, reason: e.message }; }
  };
}
