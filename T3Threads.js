const PRESET_MACHINES = [];

const KEYCHAIN_KEY = "t3-threads-widget";
const CACHE_FILE = "t3-threads-widget.json";
const READ_SCOPE = "orchestration:read";
const REFRESH_MINUTES = 5;
const REQUEST_TIMEOUT_SECONDS = 12;
const EXPIRY_WARNING_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_WINDOW_MS = 18 * 60 * 60 * 1000;
const T3_CODE_WEB = "https://app.t3.codes/settings/access";
const PAIRING_CODE = /^[2-9A-HJ-NP-Z]{12}$/i;

const COLORS = {
  background: Color.dynamic(new Color("#ffffff"), new Color("#161618")),
  text: Color.dynamic(new Color("#18181b"), new Color("#f4f4f5")),
  muted: Color.dynamic(new Color("#71717a"), new Color("#a1a1aa")),
  approval: Color.dynamic(new Color("#d97706"), new Color("#fcd34d")),
  input: Color.dynamic(new Color("#4f46e5"), new Color("#a5b4fc")),
  failed: Color.dynamic(new Color("#dc2626"), new Color("#fca5a5")),
  working: Color.dynamic(new Color("#0284c7"), new Color("#7dd3fc")),
  plan: Color.dynamic(new Color("#7c3aed"), new Color("#c4b5fd")),
  done: Color.dynamic(new Color("#059669"), new Color("#6ee7b7")),
  waiting: Color.dynamic(new Color("#71717a"), new Color("#a1a1aa")),
  open: Color.dynamic(new Color("#a1a1aa"), new Color("#71717a")),
  settled: Color.dynamic(new Color("#d4d4d8"), new Color("#3f3f46")),
};

const STATES = {
  approval: { label: "Pide permiso", rank: 0 },
  input: { label: "Te pregunta", rank: 0 },
  failed: { label: "Falló", rank: 1 },
  working: { label: "Trabajando", rank: 2 },
  plan: { label: "Plan listo", rank: 3 },
  done: { label: "Terminó", rank: 3 },
  waiting: { label: "En pausa", rank: 4 },
  open: { label: "Abierto", rank: 5 },
  settled: { label: "Resuelto", rank: 6 },
};

const LAYOUTS = {
  small: { rows: 3, title: 12, detail: 10, gap: 6, padding: 13 },
  medium: { rows: 4, title: 13, detail: 10, gap: 4, padding: 12 },
  large: { rows: 8, title: 14, detail: 11, gap: 7, padding: 15 },
};

class SessionExpiredError extends Error {}
class PairingError extends Error {}

function loadMachines() {
  return Keychain.contains(KEYCHAIN_KEY) ? JSON.parse(Keychain.get(KEYCHAIN_KEY)) : [];
}

function saveMachines(machines) {
  Keychain.set(KEYCHAIN_KEY, JSON.stringify(machines));
}

function cachePath(files) {
  return files.joinPath(files.documentsDirectory(), CACHE_FILE);
}

function loadCache() {
  const files = FileManager.local();
  const path = cachePath(files);
  if (!files.fileExists(path)) return {};
  try {
    return JSON.parse(files.readString(path));
  } catch {
    return {};
  }
}

function saveCache(cache) {
  const files = FileManager.local();
  files.writeString(cachePath(files), JSON.stringify(cache));
}

async function requestJson(url, options = {}) {
  const request = new Request(url);
  request.method = options.method ?? "GET";
  request.headers = options.headers ?? {};
  request.timeoutInterval = REQUEST_TIMEOUT_SECONDS;
  if (options.body) request.body = options.body;
  const text = await request.loadString();
  const status = request.response.statusCode;
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status, json };
}

function readPairingInput(input, fallbackUrl) {
  const text = input.trim();
  if (PAIRING_CODE.test(text)) return { url: fallbackUrl, code: text.toUpperCase() };
  const token = text.match(/[#?&]token=([^&\s]+)/);
  if (!token) return { url: fallbackUrl, code: null };
  const hosted = text.match(/[?&]host=([^&#\s]+)/);
  const address = hosted ? decodeURIComponent(hosted[1]) : text;
  const origin = address.match(/^https?:\/\/[^/?#\s]+/i);
  return { url: fallbackUrl ?? origin?.[0] ?? null, code: decodeURIComponent(token[1]) };
}

async function pairMachine(url, code) {
  const form = {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: code,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    scope: READ_SCOPE,
    client_label: "Widget de hilos",
    client_device_type: "mobile",
    client_os: "iOS",
  };
  const body = Object.entries(form)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
  const environment = await requestJson(`${url}/.well-known/t3/environment`);
  if (!environment.json?.environmentId) {
    throw new PairingError("Esa máquina no responde. Revisa que esté encendida y con T3 Code abierto.");
  }
  const session = await requestJson(`${url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!session.json?.access_token) {
    throw new PairingError(
      "T3 Code no aceptó el código. Dura 5 minutos, sirve una sola vez y es solo para la máquina donde lo creaste. Crea otro e intenta de nuevo.",
    );
  }
  return {
    url,
    environmentId: environment.json.environmentId,
    label: environment.json.label,
    token: session.json.access_token,
    expiresAt: Date.now() + session.json.expires_in * 1000,
  };
}

function requestState(request) {
  if (!request || request.kind === "auth_refresh") return null;
  return request.kind === "user_input" ? "input" : "approval";
}

function isListed(thread) {
  const { relationshipToParent, sideChat, workflowStep } = thread.lineage;
  return (
    relationshipToParent !== "subagent" &&
    sideChat !== true &&
    workflowStep !== true &&
    !thread.archivedAt &&
    !thread.deletedAt
  );
}

function subagentRequests(threads) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const requests = new Map();
  for (const thread of threads) {
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    const state = requestState(thread.pendingRuntimeRequest);
    if (!state) continue;
    let ancestor = thread;
    while (ancestor?.lineage.relationshipToParent === "subagent") {
      ancestor = byId.get(ancestor.lineage.parentThreadId);
    }
    if (ancestor) requests.set(ancestor.id, state);
  }
  return requests;
}

function threadState(thread, subagentRequest) {
  const tasks = thread.pendingBackgroundTasks ?? [];
  const requested = requestState(thread.pendingRuntimeRequest) ?? subagentRequest;
  if (requested) return requested;
  if (tasks.some((task) => task.needsUserAction)) return "input";

  const status = thread.activityRunStatus ?? thread.status;
  if (status === "running" && thread.blockedOnThreadWait) return "waiting";
  if (["running", "waiting", "preparing", "starting", "queued"].includes(status)) return "working";
  if (thread.runningSubagentCount > 0) return "working";

  if (thread.settledOverride === "settled") return "settled";
  const finishedAt = Date.parse(thread.latestRunCompletedAt ?? "");
  const visitedAt = Date.parse(thread.lastVisitedAt ?? "");
  if (thread.status === "failed" && !(finishedAt <= visitedAt)) return "failed";
  if (tasks.some((task) => task.awaited)) return "waiting";
  if (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) return "plan";
  if (thread.status === "completed" && !thread.latestRunQuiet && finishedAt > visitedAt) return "done";
  return "open";
}

function threadTime(thread, state) {
  const startedAt = thread.activityRunStartedAt ?? thread.latestRunStartedAt;
  const time =
    thread.pendingRuntimeRequest?.createdAt ??
    (STATES[state].rank === STATES.working.rank ? startedAt : null) ??
    thread.latestRunCompletedAt ??
    startedAt;
  return Date.parse(time ?? thread.latestUserMessageAt ?? thread.createdAt);
}

function summarizeSnapshot(snapshot, now) {
  const projects = new Map(snapshot.projects.map((project) => [project.id, project.title]));
  const requests = subagentRequests(snapshot.threads);
  return snapshot.threads
    .filter(isListed)
    .map((thread) => {
      const state = threadState(thread, requests.get(thread.id));
      return {
        id: thread.id,
        title: thread.title,
        project: projects.get(thread.projectId) ?? "",
        state,
        at: threadTime(thread, state),
        snoozed: Date.parse(thread.snoozedUntil ?? "") > now,
      };
    })
    .filter((thread) => !thread.snoozed || STATES[thread.state].rank <= 1)
    .sort(compareThreads)
    .slice(0, LAYOUTS.large.rows);
}

function threadRank(thread) {
  const { rank } = STATES[thread.state];
  return thread.stale ? Math.max(rank, STATES.open.rank) : rank;
}

function compareThreads(a, b) {
  return threadRank(a) - threadRank(b) || b.at - a.at;
}

async function fetchThreads(machine) {
  const url = `${machine.url}/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1`;
  const { status, json } = await requestJson(url, {
    headers: { Authorization: `Bearer ${machine.token}`, "x-t3-orchestration-protocol": "2" },
  });
  if (status === 401) throw new SessionExpiredError();
  if (!json?.threads) throw new Error(`HTTP ${status}`);
  return summarizeSnapshot(json, Date.now());
}

async function refreshMachine(machine, cached) {
  try {
    const threads = await fetchThreads(machine);
    return { status: "online", threads, fetchedAt: Date.now() };
  } catch (error) {
    const status = error instanceof SessionExpiredError ? "expired" : "offline";
    return { status, threads: cached?.threads ?? [], fetchedAt: cached?.fetchedAt ?? null };
  }
}

async function loadBoard(machines) {
  const cache = loadCache();
  const results = await Promise.all(
    machines.map((machine) => refreshMachine(machine, cache[machine.environmentId])),
  );
  saveCache(
    Object.fromEntries(machines.map((machine, index) => [machine.environmentId, results[index]])),
  );
  const sources = machines.map((machine, index) => ({ machine, ...results[index] }));
  const threads = sources
    .flatMap(({ machine, status, threads }) =>
      threads.map((thread) => ({ ...thread, machine, stale: status !== "online" })),
    )
    .sort(compareThreads);
  return { sources, threads };
}

function shortMachineName(machine) {
  const preset = PRESET_MACHINES.find((candidate) => candidate.url === machine.url);
  return preset?.name ?? machine.label;
}

function formatTime(timestamp) {
  const formatter = new DateFormatter();
  const isRecent = Math.abs(Date.now() - timestamp) < CLOCK_WINDOW_MS;
  formatter.dateFormat = isRecent ? "HH:mm" : "d MMM";
  return formatter.string(new Date(timestamp));
}

function boardNotice({ sources }) {
  const expired = sources.find((source) => source.status === "expired");
  if (expired) return `Reconecta ${shortMachineName(expired.machine)} en Scriptable`;
  const offline = sources.find((source) => source.status === "offline");
  if (offline) {
    const since = offline.fetchedAt ? ` · visto ${formatTime(offline.fetchedAt)}` : "";
    return `${shortMachineName(offline.machine)} sin conexión${since}`;
  }
  const expiring = sources.find(
    ({ machine }) => machine.expiresAt - Date.now() < EXPIRY_WARNING_DAYS * DAY_MS,
  );
  if (expiring) {
    return `Reconecta ${shortMachineName(expiring.machine)} antes del ${formatTime(expiring.machine.expiresAt)}`;
  }
  return null;
}

function boardSummary({ threads }) {
  const fresh = threads.filter((thread) => !thread.stale);
  const waiting = fresh.filter((thread) => STATES[thread.state].rank === 0).length;
  const working = fresh.filter((thread) => thread.state === "working").length;
  const parts = [];
  if (waiting) parts.push(waiting === 1 ? "1 te espera" : `${waiting} te esperan`);
  if (working) parts.push(working === 1 ? "1 trabajando" : `${working} trabajando`);
  return parts.length ? parts.join(" · ") : "Nada en marcha";
}

function threadLink(thread) {
  const environmentId = encodeURIComponent(thread.machine.environmentId);
  return `t3code://threads/${environmentId}/${encodeURIComponent(thread.id)}`;
}

function addLabel(stack, text, font, color) {
  const label = stack.addText(text);
  label.font = font;
  label.textColor = color;
  label.lineLimit = 1;
  return label;
}

function addHeader(widget, board, family) {
  const header = widget.addStack();
  header.centerAlignContent();
  header.spacing = 5;
  const notice = boardNotice(board);
  if (family !== "small") {
    addLabel(header, "T3 Code", Font.boldSystemFont(12), COLORS.text);
  }
  addLabel(
    header,
    notice ?? boardSummary(board),
    Font.mediumSystemFont(11),
    notice ? COLORS.approval : COLORS.muted,
  ).minimumScaleFactor = 0.7;
  header.addSpacer();
  if (family === "small") return;
  const refresh = header.addStack();
  refresh.centerAlignContent();
  refresh.spacing = 4;
  addLabel(refresh, formatTime(Date.now()), Font.mediumSystemFont(11), COLORS.muted);
  if (typeof refresh.setAction !== "function") return;
  const icon = refresh.addImage(SFSymbol.named("arrow.clockwise").image);
  icon.imageSize = new Size(11, 11);
  icon.tintColor = COLORS.muted;
  refresh.setAction("Actualizar", { id: "refresh" });
}

function addThreadRow(widget, thread, layout, family, showMachine) {
  const row = widget.addStack();
  row.centerAlignContent();
  row.spacing = 8;
  if (family !== "small") row.url = threadLink(thread);

  const dot = row.addStack();
  dot.size = new Size(7, 7);
  dot.cornerRadius = 3.5;
  dot.backgroundColor = thread.stale ? COLORS.open : COLORS[thread.state];

  const content = row.addStack();
  content.layoutVertically();
  content.spacing = 1;
  const dimmed = thread.stale || thread.state === "settled";
  addLabel(
    content,
    thread.title,
    Font.semiboldSystemFont(layout.title),
    dimmed ? COLORS.muted : COLORS.text,
  );

  const line = content.addStack();
  line.spacing = 3;
  const highlighted = !thread.stale && STATES[thread.state].rank <= 3;
  addLabel(
    line,
    STATES[thread.state].label,
    Font.mediumSystemFont(layout.detail),
    highlighted ? COLORS[thread.state] : COLORS.muted,
  );
  const details = [formatTime(thread.at)];
  if (family !== "small") {
    if (thread.project && thread.project !== "No project") details.push(thread.project);
    if (showMachine) details.push(shortMachineName(thread.machine));
  }
  addLabel(line, `· ${details.join(" · ")}`, Font.systemFont(layout.detail), COLORS.muted);
  row.addSpacer();
}

function createWidget(layout) {
  const widget = new ListWidget();
  widget.backgroundColor = COLORS.background;
  widget.setPadding(layout.padding, layout.padding, layout.padding, layout.padding);
  widget.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60 * 1000);
  return widget;
}

function messageWidget(title, detail, layout) {
  const widget = createWidget(layout);
  const heading = widget.addText(title);
  heading.font = Font.semiboldSystemFont(14);
  heading.textColor = COLORS.text;
  widget.addSpacer(4);
  const body = widget.addText(detail);
  body.font = Font.systemFont(12);
  body.textColor = COLORS.muted;
  return widget;
}

async function buildWidget(requestedFamily) {
  const family = LAYOUTS[requestedFamily] ? requestedFamily : "large";
  const layout = LAYOUTS[family];
  const machines = loadMachines();
  if (machines.length === 0) {
    return messageWidget(
      "Falta conectar T3 Code",
      "Abre Scriptable y toca este script para conectarlo.",
      layout,
    );
  }

  const board = await loadBoard(machines);
  const widget = createWidget(layout);
  const visible = board.threads.slice(0, layout.rows);
  widget.url = family === "small" && visible.length ? threadLink(visible[0]) : "t3code://";
  addHeader(widget, board, family);
  widget.addSpacer(layout.gap + 2);
  if (visible.length === 0) {
    addLabel(widget, "No hay hilos para mostrar", Font.systemFont(12), COLORS.muted);
  }
  visible.forEach((thread, index) => {
    if (index > 0) widget.addSpacer(layout.gap);
    addThreadRow(widget, thread, layout, family, machines.length > 1);
  });
  widget.addSpacer();
  return widget;
}

async function showMessage(title, message) {
  const alert = new Alert();
  alert.title = title;
  alert.message = message;
  alert.addAction("Listo");
  await alert.presentAlert();
}

function openPairingPage(preset) {
  const machine = preset?.environmentId ? `?machine=${preset.environmentId}` : "";
  Safari.open(`${T3_CODE_WEB}${machine}`);
}

async function connectMachine(preset) {
  const alert = new Alert();
  alert.title = preset ? `Conectar ${preset.name}` : "Conectar otra máquina";
  alert.message = preset
    ? `Pega el código que creaste en T3 Code para ${preset.name}.`
    : "Pega el enlace de emparejamiento completo, o escribe la dirección de la máquina y el código.";
  if (!preset) alert.addTextField("https://dirección-de-la-máquina");
  alert.addTextField(preset ? "Código" : "Código o enlace");
  alert.addAction("Conectar");
  alert.addAction("Crear el código en T3 Code");
  alert.addCancelAction("Cancelar");
  const choice = await alert.presentAlert();
  if (choice === -1) return;
  if (choice === 1) return openPairingPage(preset);

  const typedUrl = preset ? null : alert.textFieldValue(0).trim().replace(/\/+$/, "");
  const input = alert.textFieldValue(preset ? 0 : 1);
  const { url, code } = readPairingInput(input, preset?.url ?? (typedUrl || null));
  if (!code) {
    await showMessage("Ese código no sirve", "Son 12 letras y números. Cópialo otra vez desde T3 Code.");
    return;
  }
  if (!url) {
    await showMessage("Falta la dirección", "Escribe la dirección de la máquina, con https://.");
    return;
  }

  try {
    const machine = await pairMachine(url, code);
    const others = loadMachines().filter(
      ({ environmentId }) => environmentId !== machine.environmentId,
    );
    saveMachines([...others, machine]);
    await showMessage(
      `${shortMachineName(machine)} conectada`,
      `Solo puede leer. La conexión dura hasta el ${formatTime(machine.expiresAt)}.`,
    );
  } catch (error) {
    await showMessage(
      "No se pudo conectar",
      error instanceof PairingError ? error.message : "Revisa tu internet e intenta de nuevo.",
    );
  }
}

async function disconnectMachine() {
  const machines = loadMachines();
  const alert = new Alert();
  alert.title = "Desconectar";
  alert.message =
    "Borra la conexión de este iPhone. Para anularla también en la máquina, revócala en T3 Code: Ajustes, Compartir y acceso, Clientes autorizados.";
  machines.forEach((machine) => alert.addDestructiveAction(shortMachineName(machine)));
  alert.addCancelAction("Cancelar");
  const choice = await alert.presentSheet();
  if (choice === -1) return;
  saveMachines(machines.filter((_, index) => index !== choice));
}

async function preview(family) {
  const widget = await buildWidget(family);
  if (family === "small") await widget.presentSmall();
  else if (family === "medium") await widget.presentMedium();
  else await widget.presentLarge();
}

function menuOptions() {
  const machines = loadMachines();
  const connected = new Set(machines.map((machine) => machine.url));
  const options = PRESET_MACHINES.map((preset) => ({
    title: `${connected.has(preset.url) ? "Reconectar" : "Conectar"} ${preset.name}`,
    run: () => connectMachine(preset),
  }));
  options.push({ title: "Conectar otra máquina", run: () => connectMachine(null) });
  if (machines.length === 0) return options;
  return [
    { title: "Ver widget mediano", run: () => preview("medium") },
    { title: "Ver widget grande", run: () => preview("large") },
    { title: "Ver widget pequeño", run: () => preview("small") },
    ...options,
    { title: "Desconectar", run: disconnectMachine },
  ];
}

async function showMenu() {
  while (true) {
    const options = menuOptions();
    const alert = new Alert();
    alert.title = "Hilos de T3 Code";
    options.forEach((option) => alert.addAction(option.title));
    alert.addCancelAction("Cerrar");
    const choice = await alert.presentSheet();
    if (choice === -1) return;
    await options[choice].run();
  }
}

if (config.runsInWidget) {
  Script.setWidget(await buildWidget(config.widgetFamily));
} else {
  await showMenu();
}
Script.complete();
