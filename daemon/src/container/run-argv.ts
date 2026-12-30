// The `docker run` command for a contained ticket run (DRY-154). Pure: typed
// inputs in, argv out, so that every flag that keeps a run in is in this file.
//
// Nothing calls it yet. DRY-157 makes the volume, the sockets and the Claude
// folder and hands the result to the supervisor in place of `claude`; DRY-156
// finds containers by their labels, stops them and removes them.

/** Not a user on the host, so nothing mounted in belongs to the agent. */
export const RUN_USER = "61000:61000";

/** Where things are inside the container. */
export const INSIDE = {
  /** The run's volume: the clone, the Claude folder and HOME. */
  work: "/work",
  repo: "/work/repo",
  claude: "/work/claude",
  home: "/work/home",
  sockets: "/run/drydock/sockets",
  seed: "/run/drydock/seed",
} as const;

/** The three ways out: a loopback port inside and the socket it leads to. */
export const RELAYS = {
  hook: { port: 4461, socket: "hook.sock" },
  model: { port: 4462, socket: "model.sock" },
  web: { port: 4463, socket: "web.sock" },
} as const;

/**
 * Stands where the Claude sign-in would be, so the CLI starts signed in. The
 * proxy (DRY-155) puts the real one on each request outside the container.
 */
export const PLACEHOLDER_TOKEN = "drydock-placeholder";

export interface RunContainer {
  name: string;
  image: string;
  sessionId: string;
  /** The run's own Docker volume, mounted at `INSIDE.work`. */
  volume: string;
  /**
   * Host folder holding the sockets named in `RELAYS`, and nothing else. It is
   * mounted whole, so a socket made again after a restart is still found. The
   * run's user is nobody on the host: the folder needs mode 0711 and the sockets
   * 0666, inside a folder only the daemon's user can enter.
   */
  socketDir: string;
  /** Host folder made by `writeClaudeSeed`, copied into the run's Claude folder. */
  seedDir: string;
  limits: { memoryBytes: number; cpus: number; pids: number };
  /** Added to `drydock.session`, for the sweep to find containers by. */
  labels?: Record<string, string>;
  /** What to run inside, e.g. `["claude", "--settings", …]`. */
  command: string[];
}

/** A name Docker can't read as a path or a flag. */
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

/** `--mount` splits its value on commas, so a comma in a path would add options. */
function bind(src: string, dst: string): string {
  if (!src.startsWith("/") || src.includes(",")) throw new Error(`unusable mount source: ${src}`);
  return `type=bind,src=${src},dst=${dst},readonly`;
}

/**
 * The arguments to `docker`. The session key is named but not given: Docker
 * takes it from the environment of whoever runs the command, so it never shows
 * in the host's process list. That environment must hold DRYDOCK_SESSION_KEY.
 */
export function runContainerArgv(run: RunContainer): string[] {
  for (const value of [run.name, run.volume]) {
    if (!NAME.test(value)) throw new Error(`unusable container or volume name: ${value}`);
  }
  if (run.image.startsWith("-")) throw new Error(`unusable image: ${run.image}`);
  for (const [key, value] of Object.entries(run.limits)) {
    // Docker reads 0 as "no limit".
    if (!(value > 0)) throw new Error(`limit ${key} must be above zero`);
  }

  // Everything the agent's environment holds, apart from what the image and
  // Docker set themselves (PATH, HOSTNAME, the Node version).
  const env: Record<string, string> = {
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    HOME: INSIDE.home,
    CLAUDE_CONFIG_DIR: INSIDE.claude,
    CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${RELAYS.model.port}`,
    HTTPS_PROXY: `http://127.0.0.1:${RELAYS.web.port}`,
    HTTP_PROXY: `http://127.0.0.1:${RELAYS.web.port}`,
    NO_PROXY: "127.0.0.1,localhost",
    // No updates, telemetry or marketplace: the image is pinned, and there is no route.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    // Native addons build against the image's Node headers instead of fetching them.
    npm_config_nodedir: "/usr/local",
    DRYDOCK_SESSION_ID: run.sessionId,
    DRYDOCK_DAEMON_URL: `http://127.0.0.1:${RELAYS.hook.port}`,
  };
  const labels = { ...run.labels, "drydock.session": run.sessionId };
  const memory = String(run.limits.memoryBytes);

  return [
    "run",
    "--interactive",
    "--tty",
    // Something to reap the agent's orphans.
    "--init",
    // A missing image is a refusal, never a download of whatever has that name.
    "--pull", "never",
    "--name", run.name,
    ...Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
    // Its own loopback and nothing else.
    "--network", "none",
    // Docker otherwise copies in this host's resolver and search domains, which
    // name the home network and the tailnet. Nothing inside resolves names: the
    // proxy does.
    "--dns", "127.0.0.1",
    "--dns-search", ".",
    "--user", RUN_USER,
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    // Or Docker keeps its own copy of the terminal.
    "--log-driver", "none",
    "--memory", memory,
    // Equal to --memory, which means no swap on top of it.
    "--memory-swap", memory,
    "--cpus", String(run.limits.cpus),
    "--pids-limit", String(run.limits.pids),
    "--tmpfs", "/tmp:rw,exec,nosuid,nodev,mode=1777",
    "--mount", `type=volume,src=${run.volume},dst=${INSIDE.work}`,
    "--mount", bind(run.socketDir, INSIDE.sockets),
    "--mount", bind(run.seedDir, INSIDE.seed),
    "--workdir", INSIDE.repo,
    ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
    "--env", "DRYDOCK_SESSION_KEY",
    run.image,
    // From here on these are the entrypoint's arguments, not Docker's.
    ...Object.values(RELAYS).map((r) => `${r.port}=${INSIDE.sockets}/${r.socket}`),
    "--",
    ...run.command,
  ];
}
