// What a session gets of the daemon's own environment (DRY-147).
//
// AN ALLOWLIST. The daemon's environment holds its tracker token, database URL
// and sign-in password, and whatever else is in its `.env`, which env.ts loads
// whole and whatever the names. A list of secrets to remove would miss the next
// one, so this names what a session needs and the rest stays behind. What a host
// wants passed on besides goes in DRYDOCK_SESSION_ENV.
//
// It stops accidents (an `env` in a terminal, a test daemon on prod's database).
// It is not a boundary: a session runs as the daemon's user and can read its
// files.
//
// Dependency-free but for the marker list, for the reason markers.ts gives.
import { INHERITED_SESSION_MARKERS } from "./markers.js";

const NAMES = new Set([
  // Who, and the shell. Not its working-directory variable, which would be the
  // daemon's and not the session's.
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "HOSTNAME", "ZDOTDIR",
  "TMPDIR", "TMP", "TEMP", "MANPATH", "INFOPATH",
  // Language and terminal. Not TERM_PROGRAM: it names the terminal the daemon
  // was started from, which is not the one the session is in.
  "LANG", "LANGUAGE", "TZ", "TERM", "COLORTERM", "TERMINFO", "TERMINFO_DIRS", "NO_COLOR",
  "FORCE_COLOR", "CLICOLOR", "CLICOLOR_FORCE", "LS_COLORS", "LSCOLORS",
  "EDITOR", "VISUAL", "PAGER", "LESS", "BROWSER",
  // The user's login session: keyring, ssh and gpg agents, display.
  "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "SSH_AGENT_PID",
  "GNUPGHOME", "GPG_TTY", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
  // Reaching the network. curl reads the lower-case spellings.
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "ftp_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
  // Toolchains whose variables share no prefix.
  "GOPATH", "GOROOT", "GOBIN", "GOFLAGS", "GOPROXY", "GOPRIVATE", "GONOPROXY", "GONOSUMDB",
  "GOSUMDB", "GOTOOLCHAIN", "GOCACHE", "GOMODCACHE", "PYTHONPATH", "VIRTUAL_ENV", "JAVA_HOME",
  "KUBECONFIG", "GITHUB_TOKEN",
  // Claude Code settings outside its two prefixes.
  "API_TIMEOUT_MS", "MAX_THINKING_TOKENS", "MAX_MCP_OUTPUT_TOKENS", "MCP_TIMEOUT",
  "MCP_TOOL_TIMEOUT", "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS",
  "BASH_MAX_OUTPUT_LENGTH", "ENABLE_TOOL_SEARCH", "USE_BUILTIN_RIPGREP", "IS_SANDBOX",
]);

const PREFIXES = [
  "LC_", "XDG_", "LD_", "DYLD_", "NIX_", "WSL",
  // Claude Code: its settings and its sign-in, with the cloud providers it can
  // sign in through.
  "CLAUDE_", "ANTHROPIC_", "DISABLE_", "OTEL_",
  "AWS_", "GOOGLE_", "GCLOUD_", "CLOUDSDK_", "CLOUD_ML_", "VERTEX_", "AZURE_",
  // Toolchains and version managers.
  "GIT_", "GH_", "NODE_", "npm_config_", "NPM_CONFIG_", "NVM_", "FNM_", "VOLTA_", "COREPACK_",
  "BUN_", "PNPM_", "PIP_", "PYENV_", "CONDA_", "UV_", "CARGO_", "RUSTUP_", "SDKMAN_", "ASDF_", "MISE_",
  "HOMEBREW_", "DOCKER_",
];

/** The daemon's own settings. What it gives a session comes in `added`. */
const OWN = "DRYDOCK_";

/**
 * DRYDOCK_SESSION_ENV: variable names split by commas, each allowed to end in
 * `*`, and `*` alone for all. The daemon's own settings can't be named; an
 * entry that tries, or doesn't parse, stops the boot rather than doing nothing.
 */
export function parseSessionEnv(raw: string | undefined, errors: string[]): string[] {
  const entries = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    if (!/^([A-Za-z_][A-Za-z0-9_]*)?\*?$/.test(entry)) {
      // Not quoted: `NAME=value` here is somebody's value.
      errors.push("DRYDOCK_SESSION_ENV takes variable names split by commas, like `KUBE_*,MY_VAR`, and no values");
    } else if (entry.startsWith(OWN)) {
      errors.push(`DRYDOCK_SESSION_ENV cannot pass on ${entry}: the daemon's own settings stay out of sessions`);
    }
  }
  return entries;
}

export interface SessionEnv {
  env: Record<string, string>;
  /** Claude session markers taken out (DRY-59). */
  stripped: string[];
  /** Names of the daemon's variables that were not passed on. */
  withheld: string[];
}

/**
 * The environment to start a session's process with.
 *
 * `added` goes over what is inherited and is not filtered: it is what the spawn
 * request asked for, already checked by spawn-env.ts, under the daemon's own
 * keys. The markers come out last, over the merged result, so they win over both.
 */
export function sessionEnv(
  inherited: Record<string, string | undefined>,
  added: Record<string, string>,
  extra: readonly string[] = [],
): SessionEnv {
  const wanted = (key: string): boolean =>
    !key.startsWith(OWN) &&
    (NAMES.has(key) ||
      PREFIXES.some((p) => key.startsWith(p)) ||
      extra.some((e) => (e.endsWith("*") ? key.startsWith(e.slice(0, -1)) : key === e)));

  const env: Record<string, string> = {};
  const withheld: string[] = [];
  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (wanted(key)) env[key] = value;
    else if (!(key in added)) withheld.push(key);
  }
  Object.assign(env, added);

  const stripped: string[] = [];
  for (const key of INHERITED_SESSION_MARKERS) {
    if (!(key in env)) continue;
    delete env[key];
    stripped.push(key);
  }
  return { env, stripped, withheld };
}
