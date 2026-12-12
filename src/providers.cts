import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { type Json, SdkError } from './rpc.cjs';

const catalog: Record<string, { name: string; package: string; args: string[] }> = require('../agents.json');
const sdk = '0.3.322';
const cache = () => path.resolve(process.env.AGENT_ACP_CACHE_DIR ??
  path.join(process.env.XDG_CACHE_HOME ?? path.join(homedir(), '.cache'), 'agent-acp'));

export function agents() { return Object.entries(catalog).map(([id, item]) => ({ id, name: item.name })); }

async function execute(file: string, args: string[], env = process.env, timeout = 300000) {
  try {
    const { stdout, stderr } = await promisify(execFile)(file, args, { env, timeout, maxBuffer: 4 * 1024 * 1024 });
    return (stdout || stderr).trim();
  } catch (error) {
    throw new SdkError(`cannot run ${file}`, (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Unsupported' : 'Io');
  }
}
async function exists(file: string, mode = constants.F_OK) {
  try { await fs.access(file, mode); return true; } catch { return false; }
}
async function which(file: string, env: NodeJS.ProcessEnv) {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    const full = path.resolve(dir, file);
    if (await exists(full, constants.X_OK)) return full;
  }
}
async function read(file: string) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new SdkError('invalid provider configuration file', 'InvalidConfig');
  }
}

async function stage(dest: string, install: (dir: string) => Promise<void>) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const dir = await fs.mkdtemp(dest + '-');
  try {
    await install(dir);
    try { await fs.rename(dir, dest); }
    catch (error) { if (!await exists(dest)) throw error; }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function bridge(offline: boolean) {
  const home = path.join(cache(), 'claude-sdk-' + sdk);
  const manifest = path.join(home, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json');
  if (!await exists(manifest)) {
    await stage(home, async dir => {
      for (const name of ['package.json', 'package-lock.json']) {
        await fs.copyFile(path.join(__dirname, '../bridge', name), path.join(dir, name));
      }
      await execute('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefix', dir,
        ...(offline ? ['--offline'] : [])]);
    });
  }
  if ((await read(manifest)).version !== sdk) throw new SdkError('incomplete Claude SDK cache', 'Unsupported');
  const code = await fs.readFile(path.join(__dirname, '../bridge/claude.mjs'));
  const target = path.join(home, 'bridge-' + createHash('sha256').update(code).digest('hex') + '.mjs');
  if (!await exists(target)) {
    const dir = await fs.mkdtemp(path.join(home, 'bridge-'));
    try {
      await fs.writeFile(path.join(dir, 'bridge.mjs'), code);
      await fs.rename(path.join(dir, 'bridge.mjs'), target);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }
  return target;
}

async function resolve(name: string, offline: boolean, env: NodeJS.ProcessEnv) {
  if (!Object.hasOwn(catalog, name)) throw new SdkError('unknown agent', 'InvalidConfig');
  const binary = name === 'cursor' ? 'cursor-agent' : name;
  const found = await which(binary, env);
  if (found) return { launcher: found, cached: false };
  const item = catalog[name];
  if (name === 'cursor') {
    const { platform, arch } = process;
    const version = item.package.split('@')[1];
    const home = path.join(cache(), `cursor-${version}-${platform}-${arch}`);
    const launcher = path.join(home, binary);
    if (!await exists(launcher)) {
      if (offline || !['darwin', 'linux'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
        throw new SdkError('no local Cursor agent', 'Unsupported');
      }
      await stage(home, async dir => {
        const archive = path.join(dir, 'cursor.tar.gz');
        const url = `https://downloads.cursor.com/lab/${version}/${platform}/${arch}/agent-cli-package.tar.gz`;
        await execute('curl', ['-fsSL', '--max-time', '900', '-o', archive, url], env, 920000);
        await execute('tar', ['-xzf', archive, '--strip-components=1', '-C', dir], env);
        await fs.unlink(archive);
        if (!await exists(path.join(dir, binary))) throw new SdkError('invalid Cursor archive', 'Io');
      });
    }
    return { launcher, cached: true };
  }
  const probe = `const fs=require('node:fs'),p=require('node:path');
    for(const dir of process.env.PATH.split(p.delimiter)){
      const file=p.join(dir,process.argv[1]); if(fs.existsSync(file)){console.log(fs.realpathSync(file));process.exit(0);}
    }process.exit(1);`;
  for (const local of [true, false]) {
    if (!local && offline) break;
    try {
      const launcher = await execute('npm', ['exec', '--yes', '--package', item.package, ...(local ? ['--offline'] : []),
        '--', 'node', '-e', probe, binary], env);
      if (path.isAbsolute(launcher) && await exists(launcher)) return { launcher, cached: true };
    } catch (error) { if (!local) throw error; }
  }
  throw new SdkError(`${name} is not cached`, 'Unsupported');
}

export async function installAgent(agent: string, offline: boolean) {
  const { launcher, cached } = await resolve(agent, offline, process.env);
  let version = await execute(launcher, ['--version'], process.env, 30000);
  if (agent === 'claude') { await bridge(offline); version += '; Claude Agent SDK ' + sdk; }
  return { agent, launcher, cached, version };
}

export function modelId(config: Json, value: string) {
  return config.agent === 'opencode' && config.provider && config.models?.some((m: Json) => m.id === value)
    ? 'sdk/' + value : value;
}

function toml(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(toml).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .map(([key, v]) => JSON.stringify(key) + '=' + toml(v)).join(',') + '}';
  return JSON.stringify(value);
}

function merge(target: Json, extra: Json) {
  for (const [key, value] of Object.entries(extra)) {
    if (!Object.hasOwn(target, key)) Object.defineProperty(target, key, { value, writable: true, enumerable: true });
    else if (Array.isArray(value) && Array.isArray(target[key])) target[key].push(...value);
    else if (value && typeof value === 'object' && typeof target[key] === 'object' && target[key]) merge(target[key], value);
    else target[key] = value;
  }
}

export class Launch {
  env: NodeJS.ProcessEnv;
  argv: string[];
  private dir?: string;
  constructor(private options: Json) {
    this.env = { ...process.env, ...options.env };
    this.argv = [...(catalog[options.agent]?.args ?? []), ...(options.args ?? [])];
  }
  private async directory() {
    return this.dir ??= await fs.mkdtemp(path.join(tmpdir(), 'acp-ts-'));
  }
  async cleanup() {
    const dir = this.dir;
    this.dir = undefined;
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
  private async overlay(key: string, original: string, file: string, data: Json) {
    const dir = await this.directory();
    if (await exists(original)) {
      for (const entry of await fs.readdir(original)) {
        if (entry !== file) await fs.symlink(path.resolve(original, entry), path.join(dir, entry));
      }
    }
    await fs.writeFile(path.join(dir, file), JSON.stringify(data), { mode: 0o600 });
    this.env[key] = dir;
  }
  private async configure() {
    const { agent, models = [], provider, approvalMode, mode, model } = this.options;
    const invalid = (message: string) => new SdkError(message, 'InvalidConfig');
    if ((models.length || provider) && !['claude', 'codex', 'opencode'].includes(agent)) {
      throw new SdkError('agent does not support custom models', 'Unsupported');
    }
    if (!Array.isArray(models) || new Set(models.map(m => m.id)).size !== models.length ||
        models.some(m => !m.id?.trim() || m.contextWindow != null && (!Number.isSafeInteger(m.contextWindow) || m.contextWindow < 1))) {
      throw invalid('invalid model definitions');
    }
    const protocols: Record<string, string> = { responses: 'openai', messages: 'anthropic', 'chat-completions': 'openai-compatible' };
    let key: string | undefined;
    if (provider) {
      const url = new URL(provider.baseUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
          !Object.hasOwn(protocols, provider.protocol)) throw invalid('invalid provider');
      if (agent === 'codex' && provider.protocol !== 'responses' ||
          agent === 'claude' && provider.protocol !== 'messages' || agent === 'opencode' && !models.length) {
        throw new SdkError('provider incompatible with preset', 'Unsupported');
      }
      key = provider.apiKeyEnv;
      if (provider.apiKey != null) {
        if (key) throw invalid('choose apiKey or apiKeyEnv');
        key = 'AGENT_ACP_PROVIDER_KEY'; this.env[key] = provider.apiKey;
      }
      if (key !== undefined && !this.env[key]) throw invalid('missing provider key');
    }
    const home = this.env.HOME ?? homedir();
    if (agent === 'claude') {
      if (mode && mode !== 'build' && approvalMode) throw invalid('Claude combines mode and approval');
      if (models.some(m => m.contextWindow)) throw new SdkError('Claude context window override', 'Unsupported');
      const original = this.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude');
      const settings = await read(path.join(original, 'settings.json'));
      for (const [name, value] of Object.entries(settings.env ?? {})) {
        if (typeof value === 'string') this.env[name] ??= value;
      }
      if (provider) {
        const route = { ANTHROPIC_BASE_URL: provider.baseUrl,
          ...(key && { ANTHROPIC_AUTH_TOKEN: this.env[key], ANTHROPIC_API_KEY: '' }) };
        Object.assign(this.env, route);
        Object.assign(settings.env ??= {}, route);
      }
      if (provider || models.length) {
        const allowed = settings.availableModels ??= ['default', 'sonnet[1m]', 'opus[1m]', 'haiku'];
        for (const m of models) if (!allowed.includes(m.id)) allowed.push(m.id);
        await this.overlay('CLAUDE_CONFIG_DIR', original, 'settings.json', settings);
      }
    } else if (agent === 'opencode' && (model || approvalMode || provider || models.length)) {
      const cfg = JSON.parse(this.env.OPENCODE_CONFIG_CONTENT ?? '{}');
      if (approvalMode) {
        if (!['allow','ask','deny','yolo'].includes(approvalMode)) throw new SdkError('OpenCode permission policy', 'Unsupported');
        (cfg.permissions ??= []).push({ action: '*', resource: '*', effect: approvalMode === 'yolo' ? 'allow' : approvalMode });
      }
      const providers = cfg.providers ??= {};
      if (provider) {
        if (providers.sdk) throw invalid('provider sdk already configured');
        (cfg.policies ??= []).push({ action: 'provider.use', resource: 'sdk', effect: 'allow' });
        providers.sdk = { name: 'SDK provider', package: 'aisdk:@ai-sdk/' + protocols[provider.protocol],
          settings: { baseURL: provider.baseUrl, ...(key && { apiKey: '{env:' + key + '}' }) }, models: {} };
      }
      for (const m of models) {
        const owner = provider ? 'sdk' : m.id.split('/')[0];
        const slug = provider ? m.id : m.id.slice(owner.length + 1);
        if (!owner || !slug || [owner, slug].some(k => Object.hasOwn(Object.prototype, k))) throw invalid('invalid OpenCode model ID');
        const entry = ((providers[owner] ??= {}).models ??= {})[slug] ??= {};
        entry.name = m.name ?? m.id;
        if (m.contextWindow) (entry.limit ??= {}).context = m.contextWindow;
      }
      if (model) cfg.model = modelId(this.options, model);
      if (provider) {
        const original = this.env.OPENCODE_CONFIG_DIR ?? path.join(this.env.XDG_CONFIG_HOME ?? path.join(home,'.config'), 'opencode');
        const settings = await read(path.join(original, 'opencode.json'));
        if (settings.provider) {
          const route = providers.sdk;
          settings.provider.sdk = { name: route.name, npm: route.package.slice(6), options: route.settings, models: route.models };
          if (settings.enabled_providers && !settings.enabled_providers.includes('sdk')) settings.enabled_providers.push('sdk');
        }
        merge(settings, cfg);
        await this.overlay('OPENCODE_CONFIG_DIR', original, 'opencode.json', settings);
      }
      this.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(cfg);
    } else if (agent === 'codex' && (model || provider || models.length)) {
      const cfg = JSON.parse(this.env.CODEX_CONFIG ?? '{}');
      if (provider) {
        cfg.model_provider = this.env.MODEL_PROVIDER = 'agent-acp';
        (cfg.model_providers ??= {})['agent-acp'] = { name: 'SDK provider', base_url: provider.baseUrl,
          wire_api: 'responses', requires_openai_auth: false, env_key: key };
        if (!key) delete cfg.model_providers['agent-acp'].env_key;
      }
      if (models.length) {
        const file = cfg.model_catalog_json ?? path.join(this.env.CODEX_HOME ?? path.join(home,'.codex'), 'models_cache.json');
        const data = provider && !cfg.model_catalog_json ? {} : await read(file);
        data.models ??= [];
        for (const m of models) {
          let entry = data.models.find((entry: Json) => entry.slug === m.id);
          if (!entry) {
            entry = { slug:m.id, base_instructions:'Help the user with their coding tasks.', supported_reasoning_levels:[],
              shell_type:'shell_command', visibility:'list', supported_in_api:true, priority:0, support_verbosity:false,
              truncation_policy:{ mode:'tokens', limit:10000 }, experimental_supported_tools:[] };
            data.models.push(entry);
          }
          entry.display_name = m.name ?? m.id;
          if (m.contextWindow) entry.context_window = m.contextWindow;
        }
        cfg.model_catalog_json = path.join(await this.directory(), 'models.json');
        await fs.writeFile(cfg.model_catalog_json, JSON.stringify(data));
      }
      for (const [name, value] of Object.entries(cfg)) this.argv.push('-c', name + '=' + toml(value));
    }
  }

  async prepare(controls: boolean) {
    const { agent, executable, offline = false } = this.options;
    if (agent == null ? !executable : !Object.hasOwn(catalog, agent)) throw new SdkError('unknown agent or missing executable', 'InvalidConfig');
    if (agent === 'codex' && controls) throw new SdkError('Codex does not support toolHooks v1', 'Unsupported');
    try { await this.configure(); }
    catch (error) {
      if (error instanceof SdkError) throw error;
      throw new SdkError('invalid model or provider configuration', 'InvalidConfig');
    }
    const bundled = agent === 'claude' && controls && !executable && !this.argv.length && !await which('claude', this.env);
    const launcher = bundled ? null : executable ?? (await resolve(agent, offline, this.env)).launcher;
    if (agent === 'claude') {
      this.env.AGENT_ACP_CLAUDE_COMMAND = JSON.stringify(bundled ? null : { executable: launcher, args: this.argv });
      this.argv = [process.execPath, await bridge(offline)];
    } else this.argv.unshift(launcher);
  }
}
