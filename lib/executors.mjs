import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const responsesEndpoint = "https://api.openai.com/v1/responses";
const maxOutputBytes = 1024 * 1024;
const maxDiagnosticBytes = 12 * 1024;
const windowsCodexPaths = process.platform === "win32" ? (() => {
  const target = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const architecture = process.arch === "arm64" ? "arm64" : "x64";
  const packageRoot = process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules", "@openai") : null;
  if (!packageRoot) return [];
  const executable = root => join(root, "vendor", target, "bin", "codex.exe");
  return [
    executable(join(packageRoot, "codex", "node_modules", `@openai/codex-win32-${architecture}`)),
    executable(join(packageRoot, `codex-win32-${architecture}`)),
  ];
})() : [];

function diagnostic(value) {
  const text = String(value ?? "").trim();
  if (Buffer.byteLength(text) <= maxDiagnosticBytes) return text;
  return `${Buffer.from(text).subarray(0, maxDiagnosticBytes).toString("utf8")}…`;
}

export function parseJsonOutput(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("AI 节点没有返回有效 JSON");
  }
}

function baseEnvironment() {
  const env = {};
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function available(path) {
  return stat(path).then(file => file.isFile() && (process.platform === "win32" || Boolean(file.mode & 0o111)), () => false);
}

async function runChild(command, args, { cwd, env, signal, stdin, onChunk }) {
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("运行已取消"));
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let settled = false;
    let terminationReason;
    const cleanup = () => signal.removeEventListener("abort", abort);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolvePromise(value);
    };
    const terminate = reason => {
      if (terminationReason) return;
      terminationReason = reason;
      if (process.platform === "win32" && !child.pid) {
        child.kill();
        finish(reason);
      } else if (process.platform === "win32") {
        const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
        const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
        killer.on("error", () => { child.kill(); finish(reason); });
        killer.on("close", code => { if (code !== 0) child.kill(); finish(reason); });
      } else {
        const killGroup = name => { try { process.kill(-child.pid, name); } catch {} };
        killGroup("SIGTERM");
        const forceKill = setTimeout(() => killGroup("SIGKILL"), 1500);
        forceKill.unref();
        child.once("close", () => { clearTimeout(forceKill); finish(reason); });
      }
    };
    const abort = () => terminate(signal.reason ?? new Error("运行已取消"));

    signal.addEventListener("abort", abort, { once: true });
    child.on("error", error => finish(new Error(`无法启动 Codex CLI：${error.message}`)));
    child.stderr.on("data", chunk => { stderr = diagnostic(stderr + chunk.toString("utf8")); });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      child.stdout.pause();
      Promise.resolve().then(() => onChunk(chunk)).then(() => child.stdout.resume(), error => {
        terminate(error);
      });
    });
    child.stdin.on("error", error => { if (error.code !== "EPIPE") finish(error); });
    child.stdin.end(stdin);
    child.on("close", (code, childSignal) => {
      if (terminationReason) finish(terminationReason);
      else if (code === 0) finish(null, { stderr });
      else finish(new Error(stderr || `Codex CLI 退出，代码 ${code ?? childSignal ?? "未知"}`));
    });
  });
}

export function managedCodexHome(dataDir) {
  const home = resolve(process.env.SAO_CODEX_HOME || join(dataDir, "codex-home"));
  const userHomes = [process.env.USERPROFILE, process.env.HOME].filter(Boolean).map(path => resolve(path, ".codex"));
  if (home === dataDir || userHomes.includes(home)) {
    throw new Error("SAO_CODEX_HOME 必须是独立的托管目录，不可使用用户 Codex 主目录");
  }
  return home;
}

const codexSourceId = /^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/;

// The application home is always available. Additional Codex homes must be
// explicitly configured by the administrator; this keeps history access
// discoverable and prevents a browser request from selecting an arbitrary
// directory on the host.
export function configuredCodexHomes(dataDir) {
  const managed = managedCodexHome(dataDir);
  const homes = [{ id: "managed", label: "SAO 托管 Codex", path: managed, managed: true }];
  const configured = process.env.SAO_CODEX_HISTORY_ROOTS ?? "";
  for (const entry of configured.split(";").map(value => value.trim()).filter(Boolean)) {
    const separator = entry.indexOf("=");
    if (separator <= 0) throw new Error("SAO_CODEX_HISTORY_ROOTS 必须使用 id=绝对路径，并以分号分隔");
    const id = entry.slice(0, separator).trim();
    const path = entry.slice(separator + 1).trim();
    if (!codexSourceId.test(id) || id === "managed" || !isAbsolute(path)) {
      throw new Error("SAO_CODEX_HISTORY_ROOTS 包含无效来源编号或路径");
    }
    const resolved = resolve(path);
    const relativeToData = relative(resolve(dataDir), resolved);
    if (!relativeToData || (relativeToData !== '..' && !relativeToData.startsWith(`..${sep}`) && !isAbsolute(relativeToData))) {
      throw new Error("SAO_CODEX_HISTORY_ROOTS 不得指向应用数据目录或其子目录");
    }
    if (homes.some(item => item.path === resolved || item.id === id)) throw new Error("SAO_CODEX_HISTORY_ROOTS 不能重复来源");
    homes.push({ id, label: `外部 Codex · ${id}`, path: resolved, managed: false });
  }
  return homes;
}

async function codexExecutable() {
  if (process.env.SAO_CODEX_BIN) {
    const configured = process.env.SAO_CODEX_BIN;
    const commandName = configured.toLowerCase();
    if (process.platform === "win32" && !isAbsolute(configured) && ["codex", "codex.exe"].includes(commandName)) {
      for (const path of windowsCodexPaths) if (await available(path)) return realpath(path);
      return null;
    }
    if (!isAbsolute(configured)) {
      if (configured !== "codex") throw new Error("SAO_CODEX_BIN 必须是绝对路径，或使用 codex 命令名");
      for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
        const candidate = resolve(directory, configured);
        if (await available(candidate)) return realpath(candidate);
      }
      return null;
    }
    if (process.platform === "win32" && extname(configured).toLowerCase() !== ".exe") {
      throw new Error("Windows 上的 SAO_CODEX_BIN 必须指向原生 codex.exe");
    }
    return configured;
  }
  if (process.platform === "win32") {
    for (const path of windowsCodexPaths) if (await available(path)) return realpath(path);
    return null;
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = resolve(directory, "codex");
    if (await available(candidate)) return realpath(candidate);
  }
  return null;
}

export function parseEvents(buffer, state, onConversation, onEvent) {
  const lines = buffer.split("\n");
  const remainder = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); }
    catch { throw new Error("Codex CLI 返回了无效的 JSONL 事件"); }
    state.eventCount += 1;
    if (state.eventCount > 5000) throw new Error("Codex CLI 事件数量超过限制");
    if (!event || typeof event.type !== 'string') throw new Error('Codex CLI 事件缺少类型');
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      if (state.conversationId && event.thread_id !== state.conversationId) {
        throw new Error("Codex CLI 续接了不同的对话，已拒绝覆盖原工作空间");
      }
      if (!state.conversationId) {
        state.conversationId = event.thread_id;
        state.callback = Promise.resolve(onConversation?.(state.conversationId));
      }
    }
    onEvent?.(event);
    if (event.type === "item.completed" && event.item?.type === "agent_message") state.text = event.item.text ?? state.text;
    if (event.type === "turn.completed") { state.result = event; state.usage = event.usage; }
    if (event.type === "turn.failed") throw new Error(diagnostic(event.error?.message) || "Codex 工作流执行失败");
    if (event.type === "error") throw new Error(diagnostic(event.message ?? event.error?.message) || "Codex CLI 返回错误");
  }
  return remainder;
}

async function runCodex({ dataDir, codexHome: selectedHome, prompt, model, output = "text", workspaceDir, conversationId, signal, onConversation, onEvent, sandbox = "read-only" }) {
  if (!['read-only', 'workspace-write'].includes(sandbox)) throw new Error('Codex 沙箱配置无效');
  const executable = await codexExecutable();
  if (!executable || !(await available(executable))) throw new Error("Codex CLI 不存在或不可执行，请设置 SAO_CODEX_BIN");
  const home = selectedHome ? resolve(selectedHome) : managedCodexHome(dataDir);
  await Promise.all([mkdir(home, { recursive: true, mode: 0o700 }), mkdir(workspaceDir, { recursive: true, mode: 0o700 })]);
  const args = ["exec"];
  if (conversationId) args.push("resume", conversationId);
  args.push("--json", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check");
  if (conversationId) args.push("--config", `sandbox_mode="${sandbox}"`);
  else args.push("--sandbox", sandbox);
  args.push("--config", 'approval_policy="never"', "--config", 'shell_environment_policy.inherit="core"');
  const selectedModel = model || process.env.SAO_CODEX_MODEL;
  if (selectedModel) args.push("--model", selectedModel);
  const schemaPath = output === "json" ? join(home, `sao-output-schema-${randomUUID()}.json`) : null;
  if (schemaPath) args.push("--output-schema", schemaPath);
  args.push("-");
  const env = { ...baseEnvironment(), CODEX_HOME: home, HOME: home, USERPROFILE: home };
  if (process.env.CODEX_API_KEY) env.CODEX_API_KEY = process.env.CODEX_API_KEY;
  if (process.env.OPENAI_API_KEY) env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  const state = { eventCount: 0, text: "", conversationId: conversationId || null, callback: Promise.resolve() };
  let pending = "";
  let outputBytes = 0;
  try {
    if (schemaPath) await writeFile(schemaPath, '{"type":"object","additionalProperties":true}', { mode: 0o600 });
    await runChild(executable, args, { cwd: workspaceDir, env, signal, stdin: prompt, onChunk: async chunk => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > maxOutputBytes) throw new Error("Codex CLI 输出超过 1 MB 限制");
      pending = parseEvents(pending + chunk, state, onConversation, onEvent);
      await state.callback;
    } });
  } finally {
    if (schemaPath) await unlink(schemaPath).catch(() => {});
  }
  if (pending.trim()) parseEvents(`${pending}\n`, state, onConversation, onEvent);
  await state.callback;
  if (!state.conversationId) throw new Error("Codex CLI 未报告 thread.started 事件");
  if (typeof state.text !== "string" || !state.text) throw new Error("Codex CLI 未返回最终文本");
  if (!state.result) throw new Error('Codex CLI 未确认本轮执行完成');
  const result = { text: state.text, result: state.result, ...(state.usage === undefined ? {} : { usage: state.usage }) };
  if (output === "json") result.json = parseJsonOutput(state.text);
  return result;
}

async function runOpenAI({ prompt, model, output = "text", conversationId, signal, onConversation }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OpenAI Responses 执行器未配置 OPENAI_API_KEY");
  const selectedModel = model || process.env.SAO_OPENAI_MODEL;
  if (!selectedModel) throw new Error("OpenAI Responses 执行器未配置 SAO_OPENAI_MODEL");
  const body = { model: selectedModel, input: prompt };
  if (output === "json") body.text = { format: { type: "json_object" } };
  if (conversationId) body.previous_response_id = conversationId;
  const response = await fetch(responsesEndpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const chunks = [];
  const reader = response.body?.getReader();
  let size = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxOutputBytes) {
        await reader.cancel();
        throw new Error("OpenAI Responses 输出超过 1 MB 限制");
      }
      chunks.push(value);
    }
  }
  const raw = Buffer.concat(chunks, size).toString("utf8");
  let result;
  try { result = JSON.parse(raw); }
  catch { throw new Error(`OpenAI Responses 返回了无效 JSON${response.ok ? "" : `（HTTP ${response.status}）`}`); }
  if (!response.ok) throw new Error(diagnostic(result.error?.message) || `OpenAI Responses 请求失败（HTTP ${response.status}）`);
  if (typeof result.id !== "string" || !result.id) throw new Error("OpenAI Responses 未返回 response id");
  await onConversation?.(result.id);
  const text = typeof result.output_text === "string" ? result.output_text :
    (result.output ?? []).flatMap(item => item.content ?? []).filter(item => item.type === "output_text").map(item => item.text).join("");
  if (!text) throw new Error("OpenAI Responses 未返回最终文本");
  const outputValue = { text, result, usage: result.usage };
  if (output === "json") outputValue.json = parseJsonOutput(text);
  return outputValue;
}

export function createExecutors({ dataDir }) {
  if (!dataDir) throw new Error("dataDir 是必需配置");
  const normalizedDataDir = resolve(dataDir);
  const home = managedCodexHome(normalizedDataDir);
  const authEnvironment = selectedHome => {
    const environment = { ...baseEnvironment(), CODEX_HOME: selectedHome, HOME: selectedHome, USERPROFILE: selectedHome };
    if (process.env.CODEX_API_KEY) environment.CODEX_API_KEY = process.env.CODEX_API_KEY;
    if (process.env.OPENAI_API_KEY) environment.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
    return environment;
  };
  return {
    status: async ({ codexHome: selectedHome = home } = {}) => ({
      codex: await (async () => {
        let executable;
        try { executable = await codexExecutable(); } catch { return false; }
        if (!executable || !(await available(executable))) return false;
        if (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) return true;
        const timeout = AbortSignal.timeout(5000);
        try {
          const output = [];
          await runChild(executable, ["login", "status"], {
            cwd: normalizedDataDir,
            env: authEnvironment(resolve(selectedHome)),
            signal: timeout,
            stdin: "",
            onChunk: chunk => { if (output.join("").length + chunk.length > maxDiagnosticBytes) throw new Error("Codex 登录状态输出超过限制"); output.push(chunk); },
          });
          return /logged in|signed in/i.test(output.join(""));
        } catch { return false; }
      })(),
      openai: Boolean(process.env.OPENAI_API_KEY),
    }),
    run: async options => {
      if (!options || typeof options.prompt !== "string" || typeof options.workspaceDir !== "string" || !options.signal) {
        throw new Error("执行器参数、工作目录和 AbortSignal 是必需配置");
      }
      options.signal.throwIfAborted();
      if (options.output !== undefined && !["text", "json"].includes(options.output)) throw new Error("不支持的执行器输出类型");
      if (options.provider === "codex") return runCodex({ ...options, dataDir: normalizedDataDir });
      if (options.provider === "openai") return runOpenAI(options);
      throw new Error(`不支持的执行器：${String(options.provider)}`);
    },
  };
}
