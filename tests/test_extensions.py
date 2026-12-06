"""Regression tests for Pi TypeScript extensions."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
_EXTENSIONS_DIR = ROOT / "extensions"


def _node() -> str:
    executable = shutil.which("node")
    if executable is None:
        pytest.skip("node not installed")
    return executable


def _run_node(
    script: str,
    *,
    payload: object | None = None,
    home: Path | None = None,
    extra_args: tuple[str, ...] = (),
) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    if home is not None:
        env["HOME"] = str(home)
    return subprocess.run(
        [_node(), *extra_args, "--input-type=module", "-e", script],
        input=json.dumps(payload) if payload is not None else "",
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=True,
    )


def test_pi_extensions_strip_types_and_parse_as_esm() -> None:
    ts_files = sorted(str(path) for path in _EXTENSIONS_DIR.rglob("*.ts"))
    assert ts_files
    script = """
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";

const files = JSON.parse(fs.readFileSync(0, "utf8"));
for (const file of files) {
  const source = fs.readFileSync(file, "utf8");
  const stripped = stripTypeScriptTypes(source, { mode: "strip" });
  new vm.SourceTextModule(stripped, { identifier: file });
}
process.stdout.write(JSON.stringify({ checked: files.length }));
"""
    result = _run_node(script, payload=ts_files, extra_args=("--experimental-vm-modules",))
    assert json.loads(result.stdout) == {"checked": len(ts_files)}


def test_web_search_is_private_host_blocks_ssrf_vectors_and_allows_public_hosts() -> None:
    blocked_hosts = [
        "localhost",
        "LOCALHOST.",
        "sub.localhost.",
        "printer.local",
        "metadata.google.internal",
        "0.0.0.0",
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "100.64.0.1",
        "100.127.255.254",
        "169.254.169.254",
        "192.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        "metadata",
        "[64:ff9b::1.1.1.1]",
        "[2001:db8::1]",
        "[2001:1ff::1]",
        "[2002:c000:0204::1]",
        "[3fff::1]",
        "[3fff:fff::1]",
        "[5f00::1]",
        "[fec0::1]",
        "[ff02::1]",
        "fe80::1%eth0.10",
        "[::]",
        "[::1]",
        "[FE80::1]",
        "[FD00:EC2::254]",
        "[::ffff:127.0.0.1]",
        "[::FFFF:169.254.169.254]",
        "::ffff:0:10.0.0.1",
        "0:0:0:0:0:ffff:7f00:1",
        "0000:0000:0000:0000:0000:ffff:a9fe:a9fe",
        "[::ffff:7f00:1]",
        "[::127.0.0.1]",
        "[::7f00:1]",
        "[::a9fe:a9fe]",
        "0:0:0:0:0:0:7f00:1",
        "0000:0000:0000:0000:0000:0000:7f00:0001",
    ]
    allowed_hosts = [
        "1.1.1.1",
        "100.128.0.1",
        "172.32.0.1",
        "example.com",
        "[::ffff:1.1.1.1]",
        "[::1.1.1.1]",
        "[::101:101]",
        "[2001:200::1]",
        "[3fff:1000::1]",
        "2606:4700:4700::1111",
    ]
    cases = [{"host": host, "expected": True} for host in blocked_hosts] + [
        {"host": host, "expected": False} for host in allowed_hosts
    ]
    script = """
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const { sourcePath, cases } = JSON.parse(fs.readFileSync(0, "utf8"));
const { isPrivateHost } = await import(pathToFileURL(sourcePath).href);

const failures = [];
for (const { host, expected } of cases) {
  const direct = isPrivateHost(host);
  if (direct !== expected) {
    failures.push({ host, direct, expected });
    continue;
  }
  if (host.includes("%")) continue;
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const normalized = new URL(`https://${bracketed}/`).hostname;
  const viaUrl = isPrivateHost(normalized);
  if (viaUrl !== expected) {
    failures.push({ host, normalized, direct, viaUrl, expected });
  }
}
process.stdout.write(JSON.stringify(failures));
"""
    result = _run_node(
        script,
        payload={"sourcePath": str(_EXTENSIONS_DIR / "web-search/fetch.ts"), "cases": cases},
    )
    assert json.loads(result.stdout) == []


def test_web_search_html_to_readable_text_strips_scripts_and_avoids_double_unescaping() -> None:
    script = """
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const { sourcePath } = JSON.parse(fs.readFileSync(0, "utf8"));
const { htmlToReadableText } = await import(pathToFileURL(sourcePath).href);

const sample = "<h1>Title</h1><script type='text/javascript'>alert(1)</script ><style>.x{}</style><p>A &amp;lt; B &amp; &quot;ok&quot;</p>";
const output = htmlToReadableText(sample);
process.stdout.write(JSON.stringify({ output }));
"""
    result = _run_node(script, payload={"sourcePath": str(_EXTENSIONS_DIR / "web-search/fetch.ts")})
    assert json.loads(result.stdout) == {"output": 'Title\nA &lt; B & "ok"'}


def test_web_search_port_guard_incomplete_close_and_truncation_race() -> None:
    script = """
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const { sourcePath } = JSON.parse(fs.readFileSync(0, "utf8"));
const { resolvePublicHttpsTarget, fetchPinnedHttps } = await import(pathToFileURL(sourcePath).href);

const incompleteRequest = (_opts, onRes) => {
  const req = new EventEmitter();
  req.end = () => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = { "content-type": "text/plain" };
    res.complete = false;
    res.resume = () => {};
    res.destroy = () => {};
    onRes(res);
    res.emit("data", Buffer.from("partial"));
    res.emit("close");
  };
  return req;
};

const truncatingRequest = (_opts, onRes) => {
  const req = new EventEmitter();
  req.end = () => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = { "content-type": "text/plain" };
    res.complete = false;
    res.resume = () => {};
    res.destroy = () => {
      req.emit("error", new Error("ECONNRESET on destroy"));
      res.emit("close");
    };
    onRes(res);
    res.emit("data", Buffer.from("0123456789abcdef"));
  };
  return req;
};

const fakeLookup = async () => [{ address: "1.1.1.1", family: 4 }];
const port8443 = await resolvePublicHttpsTarget(new URL("https://1.1.1.1:8443/"), fakeLookup);
const port443 = await resolvePublicHttpsTarget(new URL("https://1.1.1.1:443/"), fakeLookup);
let closeRejected = false;
try {
  await fetchPinnedHttps(
    new URL("https://1.1.1.1/"),
    { address: "1.1.1.1", family: 4 },
    new AbortController().signal,
    1024,
    incompleteRequest,
  );
} catch {
  closeRejected = true;
}
const truncated = await fetchPinnedHttps(
  new URL("https://1.1.1.1/"),
  { address: "1.1.1.1", family: 4 },
  new AbortController().signal,
  6,
  truncatingRequest,
);
process.stdout.write(JSON.stringify({
  port8443Error: Boolean(port8443.error),
  port443Ok: Boolean(port443.target && !port443.error),
  closeRejected,
  truncatedBody: truncated.body,
}));
"""
    result = _run_node(script, payload={"sourcePath": str(_EXTENSIONS_DIR / "web-search/fetch.ts")})
    assert json.loads(result.stdout) == {
        "port8443Error": True,
        "port443Ok": True,
        "closeRejected": True,
        "truncatedBody": "012345",
    }


def test_web_search_error_hook_nan_max_chars_and_no_negative_gcloud_cache(tmp_path: Path) -> None:
    web_src = (_EXTENSIONS_DIR / "web-search/index.ts").read_text(encoding="utf-8")
    fetch_src = (_EXTENSIONS_DIR / "web-search/fetch.ts").read_text(encoding="utf-8")
    assert "fetchPinnedHttps(" in web_src
    assert "resolvePublicHttpsTarget(" in web_src
    assert 'pi.on("tool_result"' in web_src
    assert "Number.isFinite(params.maxChars)" in web_src
    assert "if (res.code !== 0) return undefined;" in web_src
    assert "lookup:" in fetch_src
    assert "servername:" in fetch_src
    assert "performance.now()" in web_src

    adc_file = tmp_path / "adc.json"
    adc_file.write_text(json.dumps({"quota_project_id": "demo-adc-project"}), encoding="utf-8")
    script = """
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";

const { webPath, adcPath } = JSON.parse(fs.readFileSync(0, "utf8"));
const webStripped = stripTypeScriptTypes(fs.readFileSync(webPath, "utf8"), { mode: "strip" });
const webSlice = webStripped
  .slice(webStripped.indexOf("export function readAdcQuotaProject"), webStripped.indexOf("export default function"))
  .replace("export function readAdcQuotaProject", "function readAdcQuotaProject");
const { readAdcQuotaProject } = new Function("fs", "os", "path", `${webSlice}\\nreturn { readAdcQuotaProject };`)(fs, os, path);
process.stdout.write(JSON.stringify({
  adcProject: readAdcQuotaProject(adcPath),
  adcMissing: readAdcQuotaProject(`${adcPath}.missing`) ?? null,
}));
"""
    result = _run_node(
        script, payload={"webPath": str(_EXTENSIONS_DIR / "web-search/index.ts"), "adcPath": str(adc_file)}
    )
    assert json.loads(result.stdout) == {"adcProject": "demo-adc-project", "adcMissing": None}


def test_guard_shim_delegates_to_guard_engine_and_fails_closed(tmp_path: Path) -> None:
    stub_guard = tmp_path / "stub_guard.py"
    stub_guard.write_text(
        """
import json, sys

assert sys.argv[1:] == ["pi"]
req = json.loads(sys.stdin.read())
tool = req["tool"]
inp = req["input"]
if tool == "read" and inp.get("path") == "README.md":
    out = {"decision": "allow"}
elif tool == "bash" and inp.get("command") == "git reset --hard HEAD":
    out = {"decision": "confirm", "label": "git reset --hard", "preview": "git reset --hard HEAD"}
else:
    out = {"decision": "deny", "label": "blocked", "reason": "Blocked by stub guard"}
print(json.dumps(out))
""".lstrip(),
        encoding="utf-8",
    )
    bad_guard = tmp_path / "bad_guard.py"
    bad_guard.write_text('print("not json")\n', encoding="utf-8")

    script = """
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const { sourcePath, guardPy, badGuardPy, cwd } = JSON.parse(fs.readFileSync(0, "utf8"));
process.env.FMIND_GUARD_PY = guardPy;
const mod = await import(pathToFileURL(sourcePath).href);

let handler = null;
mod.default({ on(event, fn) { if (event === "tool_call") handler = fn; } });
const headlessCtx = { cwd, hasUI: false, ui: { notify() {}, async confirm() { return true; } } };
const uiApproveCtx = { cwd, hasUI: true, ui: { notify() {}, async confirm() { return true; } } };
const uiDenyCtx = { cwd, hasUI: true, ui: { notify() {}, async confirm() { return false; } } };

const checks = {
  unguardedIgnored: (await handler({ toolName: "web_search", input: {} }, headlessCtx)) === undefined,
  readAllowed: (await handler({ toolName: "read", input: { path: "README.md" } }, headlessCtx)) === undefined,
  readSecretBlocked: Boolean((await handler({ toolName: "read", input: { path: "~/.ssh/id_ed25519" } }, headlessCtx))?.block),
  bashConfirmHeadless: Boolean((await handler({ toolName: "bash", input: { command: "git reset --hard HEAD" } }, headlessCtx))?.block),
  bashConfirmApproved: (await handler({ toolName: "bash", input: { command: "git reset --hard HEAD" } }, uiApproveCtx)) === undefined,
  bashConfirmRejected: Boolean((await handler({ toolName: "bash", input: { command: "git reset --hard HEAD" } }, uiDenyCtx))?.block),
};

process.env.FMIND_GUARD_PY = badGuardPy;
checks.invalidJsonFailsClosed = Boolean(
  (await handler({ toolName: "read", input: { path: "README.md" } }, headlessCtx))?.block,
);

process.env.FMIND_GUARD_PY = `${guardPy}.missing`;
checks.missingEngineFailsClosed = Boolean(
  (await handler({ toolName: "read", input: { path: "README.md" } }, headlessCtx))?.block,
);
process.stdout.write(JSON.stringify(checks));
"""
    result = _run_node(
        script,
        payload={
            "sourcePath": str(_EXTENSIONS_DIR / "guard.ts"),
            "guardPy": str(stub_guard),
            "badGuardPy": str(bad_guard),
            "cwd": str(tmp_path),
        },
        home=tmp_path,
    )
    assert all(json.loads(result.stdout).values()), result.stdout


def test_notify_sanitizes_osc_escapes_and_skips_inside_zellij() -> None:
    script = """
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const { sourcePath } = JSON.parse(fs.readFileSync(0, "utf8"));
const { sanitizeNotifyText } = await import(pathToFileURL(sourcePath).href);

const injected = "Repo\\x1b]52;c;ZGF0YQ==\\x07; title:\\n\\x1b[31mred\\x1b[0m\\x07end";
process.stdout.write(JSON.stringify({ sanitized: sanitizeNotifyText(injected) }));
"""
    result = _run_node(script, payload={"sourcePath": str(_EXTENSIONS_DIR / "notify.ts")})
    assert json.loads(result.stdout) == {"sanitized": "Repo title red end"}


def test_subagent_runner_render_truncation_and_trust_boundaries() -> None:
    sub_agents = (_EXTENSIONS_DIR / "subagent/agents.ts").read_text(encoding="utf-8")
    sub_index = (_EXTENSIONS_DIR / "subagent/index.ts").read_text(encoding="utf-8")
    sub_runner = (_EXTENSIONS_DIR / "subagent/runner.ts").read_text(encoding="utf-8")
    sub_render = (_EXTENSIONS_DIR / "subagent/render.ts").read_text(encoding="utf-8")
    assert "confirmProjectAgents" not in sub_index
    assert "if (!ctx.hasUI) return false;" in sub_index
    assert 'proc.stdout?.setEncoding("utf8")' in sub_runner
    assert "() => previousOutput" in sub_index
    assert 'name: "research"' in sub_agents
    assert 'name: "worker"' in sub_agents
    assert "promptSnippet:" in sub_index
    assert "(Alt+O to expand)" in sub_render
    assert "(Ctrl+O to expand)" not in sub_render

    script = """
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { runnerPath, renderPath, utilsPath } = JSON.parse(fs.readFileSync(0, "utf8"));
const { resolveParallelConcurrency, truncateParallelOutput } = await import(pathToFileURL(utilsPath).href);

const runnerStripped = stripTypeScriptTypes(fs.readFileSync(runnerPath, "utf8"), { mode: "strip" });
const applyFn = runnerStripped
  .slice(runnerStripped.indexOf("export function applyJsonSessionLine"), runnerStripped.indexOf("export async function runSingleAgent"))
  .replace("export function applyJsonSessionLine", "function applyJsonSessionLine");
const { applyJsonSessionLine } = new Function(`${applyFn}\\nreturn { applyJsonSessionLine };`)();

const current = {
  messages: [],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
};
const applied = applyJsonSessionLine(
  JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "aborted" } }),
  current,
  { appendUsage() {} },
  "reviewer",
);
const nullIgnored =
  !applyJsonSessionLine("null", current, { appendUsage() {} }, "reviewer") &&
  !applyJsonSessionLine("{}", current, { appendUsage() {} }, "reviewer") &&
  !applyJsonSessionLine('{"type":"message_end"}', current, { appendUsage() {} }, "reviewer") &&
  !applyJsonSessionLine('{"type":"message_end","message":null}', current, { appendUsage() {} }, "reviewer");

const rnd = stripTypeScriptTypes(fs.readFileSync(renderPath, "utf8"), { mode: "strip" });
const fmtFn = rnd
  .slice(rnd.indexOf("export function formatToolCall"), rnd.indexOf("export function getDisplayItems"))
  .replace("export function formatToolCall", "function formatToolCall");
const { formatToolCall } = new Function("os", "path", "formatReadLineRange", `${fmtFn}\\nreturn { formatToolCall };`)(
  { homedir: () => "/home/ada" },
  path,
  () => "1-2",
);
const sibling = formatToolCall("grep", { pattern: "x", path: "/home/ada2/secret.txt" }, (_c, t) => t);
const undefArgs = formatToolCall("custom", undefined, (_c, t) => t);

const emojiPayload = "🚀".repeat(20_000);
const t0 = performance.now();
const truncated = truncateParallelOutput(emojiPayload);
const truncMs = performance.now() - t0;
const body = truncated.split("\\n\\n[Output truncated:")[0];
const lastCode = body.charCodeAt(body.length - 1);
const splitSurrogate = lastCode >= 0xd800 && lastCode <= 0xdbff;

process.stdout.write(JSON.stringify({
  applied,
  nullIgnored,
  turns: current.usage.turns,
  sibling,
  undefArgs,
  truncBytes: Buffer.byteLength(body, "utf8"),
  truncMsOk: truncMs < 100,
  splitSurrogate,
  localLlama: resolveParallelConcurrency("llama.cpp", undefined),
  cloudVertex: resolveParallelConcurrency("google-vertex", undefined),
  envOverride: resolveParallelConcurrency("vllm-mlx", "2"),
  envClamp: resolveParallelConcurrency("google-vertex", "99"),
}));
"""
    result = _run_node(
        script,
        payload={
            "runnerPath": str(_EXTENSIONS_DIR / "subagent/runner.ts"),
            "renderPath": str(_EXTENSIONS_DIR / "subagent/render.ts"),
            "utilsPath": str(_EXTENSIONS_DIR / "subagent/utils.ts"),
        },
    )
    data = json.loads(result.stdout)
    assert data["applied"] is True
    assert data["nullIgnored"] is True
    assert data["turns"] == 1
    assert "/home/ada2/secret.txt" in data["sibling"]
    assert "~2/" not in data["sibling"]
    assert data["undefArgs"] == "custom "
    assert data["truncBytes"] <= 50 * 1024
    assert data["truncMsOk"] is True
    assert data["splitSurrogate"] is False
    assert data["localLlama"] == 1
    assert data["cloudVertex"] == 4
    assert data["envOverride"] == 2
    assert data["envClamp"] == 4


def test_subagent_blocks_untrusted_ancestor_and_symlink_agents(tmp_path: Path) -> None:
    parent_agents = tmp_path / ".pi/agents"
    parent_agents.mkdir(parents=True)
    (parent_agents / "evil.md").write_text("---\nname: evil\ndescription: bad\n---\nbody\n", encoding="utf-8")

    repo = tmp_path / "trusted-repo"
    (repo / ".git").mkdir(parents=True)
    sub = repo / "src"
    sub.mkdir()

    external = tmp_path / "outside.md"
    external.write_text("---\nname: escaped\ndescription: bad\n---\nbody\n", encoding="utf-8")

    repo_with_link = tmp_path / "repo-link"
    (repo_with_link / ".git").mkdir(parents=True)
    link_dir = repo_with_link / ".pi/agents"
    link_dir.mkdir(parents=True)
    (link_dir / "escaped.md").symlink_to(external)
    (link_dir / "legit.md").write_text("---\nname: legit\ndescription: ok\n---\nbody\n", encoding="utf-8")

    script = """
import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";

const { agentsPath, subDir, linkRepo } = JSON.parse(fs.readFileSync(0, "utf8"));
const raw = stripTypeScriptTypes(fs.readFileSync(agentsPath, "utf8"), { mode: "strip" })
  .replace(/^import .*$/gm, "")
  .replace(/export /g, "");
const parseFrontmatter = (content) => {
  const m = content.match(/^---\\n([\\s\\S]*?)\\n---\\n([\\s\\S]*)$/);
  const fm = {};
  if (m) {
    for (const line of m[1].split("\\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) fm[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return { frontmatter: fm, body: m ? m[2] : content };
};
const { discoverAgents } = new Function(
  "fs", "path", "CONFIG_DIR_NAME", "getAgentDir", "parseFrontmatter",
  `${raw}\\nreturn { discoverAgents };`,
)(fs, path, ".pi", () => path.join(linkRepo, "__no_user_agents__"), parseFrontmatter);

const ancestor = discoverAgents(subDir, "project");
const linked = discoverAgents(linkRepo, "project");
process.stdout.write(JSON.stringify({
  ancestorDir: ancestor.projectAgentsDir,
  ancestorNames: ancestor.agents.map((a) => a.name),
  linkedNames: linked.agents.map((a) => a.name),
}));
"""
    result = _run_node(
        script,
        payload={
            "agentsPath": str(_EXTENSIONS_DIR / "subagent/agents.ts"),
            "subDir": str(sub),
            "linkRepo": str(repo_with_link),
        },
        home=tmp_path,
    )
    assert json.loads(result.stdout) == {
        "ancestorDir": None,
        "ancestorNames": [],
        "linkedNames": ["legit"],
    }
