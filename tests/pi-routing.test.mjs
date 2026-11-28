import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHandler, readConfig, selectModel } from '../integrations/pi/routing.mjs';

const model = (provider, id, supported, api = 'faux') => ({ provider, id, supported, api });
const a = model('one', 'a', ['off']);
const b = model('one', 'b', ['off', 'medium', 'high']);
const c = model('two', 'c', ['off', 'high']);
const virtual = model('one', 'virtual', ['off', 'high'], 'pi-virtual');
const models = [a, b, c, virtual];
const registry = (items = models) => ({ getAvailable: () => items, getAll: () => items, refresh: async options => { assert.equal(options.allowNetwork, false); return { errors: new Map(), aborted: false }; }, getError: () => undefined });
const supported = m => m.supported;
const config = () => ({ tiers: { basic: { candidates: ['one/a'] }, standard: { candidates: ['one/a', 'one/b'] }, critical: { candidates: ['two/c'] } } });

test('各档选择最低支持档并按候选替补', () => {
  assert.equal(selectModel(config(), 'basic', registry(), supported), 'one/a:off');
  assert.equal(selectModel(config(), 'standard', registry(), supported), 'one/b:medium');
  assert.equal(selectModel(config(), 'critical', registry(), supported), 'two/c:high');
  const x = config(); x.tiers.standard.minimumThinking = 'low';
  assert.equal(selectModel(x, 'standard', registry(), supported), 'one/b:medium');
});
test('禁用优先于偏好，实体和后缀冲突安全替补', () => {
  const x = config(); x.tiers.critical.candidates = ['one/virtual', 'one/b', 'two/c'];
  x.deny = { providers: ['one'] }; x.prefer = { models: ['one/b'], providers: ['one'] };
  assert.equal(selectModel(x, 'critical', registry(), supported), 'two/c:high');
  delete x.deny; delete x.prefer;
  assert.equal(selectModel(x, 'critical', registry(), supported), 'one/b:high');
  x.prefer = { models: ['two/c', 'one/b'] };
  assert.equal(selectModel(x, 'critical', registry(), supported), 'two/c:high');
  delete x.prefer;
  assert.equal(selectModel(x, 'critical', registry([...models, model('one', 'b:high', ['off'])]), supported), 'two/c:high');
});
test('找不到时区分无可用、被禁用、强度不够', () => {
  const x = config();
  assert.throws(() => selectModel(x, 'standard', registry([]), supported), /无可用模型/);
  x.deny = { providers: ['one'] };
  assert.throws(() => selectModel(x, 'standard', registry(), supported), /规则筛除/);
  delete x.deny; x.tiers.standard.candidates = ['one/a'];
  assert.throws(() => selectModel(x, 'standard', registry(), supported), /思考强度不够/);
  x.tiers.standard.candidates = ['one/virtual'];
  assert.throws(() => selectModel(x, 'standard', registry(), supported), /无可用模型/);
});
test('绑定根目录、离线刷新失败和无配置均停派，不随会话目录绕过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-routing-'));
  const other = mkdtempSync(join(tmpdir(), 'crew-other-'));
  try {
    const ctx = { cwd: dir, modelRegistry: registry(), model: a, thinkingLevel: 'low' };
    const run = async (input, root = dir) => { const event = { toolName: 'Agent', input }; return { out: await makeHandler(supported, root)(event, ctx), input }; };
    assert.match((await run({ model: 'one/a' })).out.reason, /缺少/);
    assert.match((await run({ model: 'crew:basic' }, 'relative')).out.reason, /绝对项目根/);
    assert.match((await makeHandler(supported, undefined)({ toolName: 'Agent', input: {} }, ctx)).reason, /绝对项目根/);
    mkdirSync(join(dir, '.team')); const path = join(dir, '.team/model-routing.json');
    writeFileSync(path, JSON.stringify(config()));
    assert.equal(readConfig(dir).tiers.basic.candidates[0], 'one/a');
    for (const cwd of [dir, other, join(dir, 'subdirectory')]) {
      ctx.cwd = cwd;
      for (const input of [{}, { model: 'one/a' }, { model: 'auto:basic' }, { resume: 'prior' }]) assert.equal((await run(input)).out.block, true);
      assert.equal((await run({ model: 'crew:standard' })).input.model, 'one/b:medium');
    }
    assert.equal(ctx.model, a); assert.equal(ctx.thinkingLevel, 'low');
    ctx.modelRegistry.refresh = async () => { throw new Error('不输出原始错误'); };
    assert.match((await run({ model: 'crew:basic' })).out.reason, /刷新.*失败/);
    ctx.modelRegistry.refresh = async () => ({ errors: new Map([['x', new Error('private')]]) });
    assert.match((await run({ model: 'crew:basic' })).out.reason, /刷新.*失败/);
    writeFileSync(path, '{'); assert.match((await run({ model: 'crew:basic' })).out.reason, /配置错误/);
    writeFileSync(path, JSON.stringify({ ...config(), unexpected: true })); assert.match((await run({ model: 'crew:basic' })).out.reason, /未知字段/);
    rmSync(path); assert.match((await run({})).out.reason, /缺少/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});
