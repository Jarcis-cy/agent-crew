import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.PI_WEB_ROOT;
if (!process.env.CREW_ROUTING_TEST_CHILD) {
  test('真实 Pi 回归在无凭据的干净子进程运行', { skip: !root && '设置 PI_WEB_ROOT 指向装有 Pi 的 pi-web 目录' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crew-clean-pi-'));
    try {
      const home = join(dir, 'home'), agent = join(home, 'agent'), project = join(dir, 'project');
      await mkdir(agent, { recursive: true }); await mkdir(project);
      const child = spawnSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], {
        cwd: resolve('.'), encoding: 'utf8', timeout: 60000,
        env: { HOME: home, USERPROFILE: home, TMPDIR: dir, PI_CODING_AGENT_DIR: agent, CREW_ROUTING_ROOT: project, PI_WEB_ROOT: root, CREW_ROUTING_TEST_CHILD: '1' },
      });
      assert.equal(child.status, 0, `隔离测试失败：\n${child.stdout}\n${child.stderr}`);
      assert.match(child.stdout, /实体派发和稳定配置更新/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
} else {
  test('真实 Agent：实体派发和稳定配置更新', async () => {
    const project = process.env.CREW_ROUTING_ROOT, agent = process.env.PI_CODING_AGENT_DIR;
    const allowedEnv = new Set(['HOME', 'USERPROFILE', 'TMPDIR', 'PI_CODING_AGENT_DIR', 'CREW_ROUTING_ROOT', 'PI_WEB_ROOT', 'CREW_ROUTING_TEST_CHILD', 'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID']);
    assert.equal(Object.keys(process.env).every(key => allowedEnv.has(key)), true, '测试进程只能含明确列出的非敏感环境变量');
    const req = createRequire(join(root, 'package.json'));
    const ai = await import(pathToFileURL(join(root, 'node_modules/@earendil-works/pi-ai/dist/index.js')).href);
    const pi = await import(pathToFileURL(join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href);
    const { createJiti } = await import(pathToFileURL(req.resolve('jiti')).href);
    const jiti = createJiti(join(root, 'fixture.mjs'));
    const { createSubagentController } = await jiti.import(join(root, 'lib/subagent-runtime.ts'));
    const { createSubagentExtension } = await jiti.import(join(root, 'lib/subagent-extension.ts'));
    const sessions = new Map();
    try {
      await mkdir(join(agent, 'agents')); await mkdir(join(project, '.team'));
      await writeFile(join(agent, 'agents/fixture.md'), '---\ndescription: fixture\ntools: read\nload_skills: false\nload_extensions: false\nmax_turns: 1\n---\nReply briefly.\n');
      const configPath = join(project, '.team/model-routing.json');
      const config = { tiers: { basic: { candidates: ['faux/primary'] }, standard: { candidates: ['faux/alias', 'faux/primary'] }, critical: { candidates: ['faux/primary', 'faux/backup'] } }, deny: { models: ['faux/primary:high'] } };
      await writeFile(configPath, JSON.stringify(config));
      const faux = ai.fauxProvider({ models: [{ id: 'parent', reasoning: true }, { id: 'primary', reasoning: true }, { id: 'backup', reasoning: true }] });
      const modelsPath = join(agent, 'models.json');
      const runtime = await pi.ModelRuntime.create({ authPath: join(agent, 'auth.json'), modelsPath, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);
      runtime.registerVirtualModel({ provider: 'faux', id: 'alias', name: 'Alias', thinkingLevels: ['medium'], route: () => { throw new Error('virtual model must not run'); } });
      await runtime.refresh({ allowNetwork: false });
      assert.equal(runtime.getModel('faux', 'alias').api, 'pi-virtual');
      assert.ok(runtime.getAvailableSnapshot().some(m => m.provider === 'faux' && m.id === 'alias'));
      const extensionRuntime = {};
      const services = await pi.createAgentSessionServices({ cwd: project, agentDir: agent, modelRuntime: runtime, settingsManager: pi.SettingsManager.inMemory(), resourceLoaderOptions: {
        noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        additionalExtensionPaths: [resolve('integrations/pi/index.ts')], extensionFactories: [createSubagentExtension(extensionRuntime, () => [])],
      } });
      const { session: parent } = await pi.createAgentSessionFromServices({ services, sessionManager: pi.SessionManager.create(project, join(agent, 'sessions')), model: faux.getModel('parent'), thinkingLevel: 'low' });
      const registerSession = inner => {
        const wrapper = { inner, cwd: project, sessionFile: inner.sessionFile ?? '', isAlive: () => true, isRunning: () => inner.isStreaming, waitUntilReady: async () => {} };
        sessions.set(inner.sessionId, wrapper); return wrapper;
      };
      registerSession(parent);
      const controller = createSubagentController({ getSession: id => sessions.get(id), registerSession, resolveSessionPath: async id => sessions.get(id)?.sessionFile ?? null,
        reopenSession: async () => { throw new Error('not used'); }, invalidateSessionList() {}, isBuiltInSubagentsEnabled: () => true });
      Object.assign(extensionRuntime, controller.extensionRuntime);
      const answer = text => ai.fauxAssistantMessage([ai.fauxText(text)]);
      const dispatch = async (model, expectedModel, expectedLevel, expectedError) => {
        const count = sessions.size;
        faux.setResponses([ai.fauxAssistantMessage([ai.fauxToolCall('Agent', { subagent_type: 'fixture', description: 'fixture', prompt: 'Reply with CHILD_OK', model })], { stopReason: 'toolUse' }), ...(expectedError ? [] : [answer('CHILD_OK')]), answer('PARENT_OK')]);
        await parent.prompt('Run the fixture.');
        assert.equal(parent.model.id, 'parent'); assert.equal(parent.thinkingLevel, 'low');
        const result = parent.messages.findLast(m => m.role === 'toolResult' && m.toolName === 'Agent');
        if (expectedError) {
          assert.equal(sessions.size, count); assert.equal(result.isError, true);
          assert.match(result.content.map(c => c.text ?? '').join(''), expectedError);
        } else {
          assert.equal(sessions.size, count + 1);
          const child = [...sessions.values()].at(-1).inner;
          assert.equal(child.model.provider, 'faux'); assert.equal(child.model.id, expectedModel); assert.equal(child.thinkingLevel, expectedLevel);
          assert.ok(result.content.some(c => c.text?.includes('CHILD_OK')));
        }
      };
      await dispatch('crew:standard', 'primary', 'medium');
      assert.equal(runtime.getModel('faux', 'primary:high'), undefined);
      await writeFile(modelsPath, JSON.stringify({ providers: { faux: { models: [{ id: 'primary:high' }] } } }));
      assert.equal(runtime.getModel('faux', 'primary:high'), undefined, '父会话仍持有旧快照');
      await dispatch('crew:critical', 'backup', 'high');
      assert.ok(runtime.getModel('faux', 'primary:high'));
      await writeFile(modelsPath, JSON.stringify({ providers: { faux: { modelOverrides: { primary: { reasoning: false } } } } }));
      assert.equal(runtime.getModel('faux', 'primary').reasoning, true, '父会话仍持有旧能力');
      await dispatch('crew:critical', 'backup', 'high');
      assert.equal(runtime.getModel('faux', 'primary').reasoning, false);
      config.tiers.critical.candidates = ['faux/primary']; await writeFile(configPath, JSON.stringify(config));
      await dispatch('crew:critical', undefined, undefined, /思考强度不够/);
      config.tiers.critical.candidates = ['faux/missing']; await writeFile(configPath, JSON.stringify(config));
      await dispatch('crew:critical', undefined, undefined, /无可用模型/);
      for (const model of ['faux/primary', undefined]) await dispatch(model, undefined, undefined, /必须指定/);
    } finally { for (const { inner } of sessions.values()) inner.dispose(); }
  });
}
