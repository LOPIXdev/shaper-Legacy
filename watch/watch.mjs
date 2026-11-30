const mic = document.querySelector("#mic");
const speech = document.querySelector("#speech");
const speechText = document.querySelector("#speech-text");
const slot = document.querySelector("#tracking-slot");
const status = document.querySelector("#watch-status");
const lastSent = document.querySelector("#last-sent");
const response = document.querySelector("#watch-response");
const sentAt = document.querySelector("#sent-at");
const receivedAt = document.querySelector("#received-at");
const transcript = document.querySelector("#transcript");
const retry = document.querySelector("#retry");
const timeFormat = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const labels = {
  sending: "Gönderiliyor",
  accepted: "Kabul edildi",
  pending: "Yanıt bekleniyor",
  received: "Yanıt alındı",
  failure: "İstek başarısız",
};
const errors = {
  reply_expired: "Yanıt süresi doldu. Kayıt işlenmiş olabilir.",
  unrecognized_command: "Komut anlaşılmadı. Yerel örnekleri kullan.",
  queue_full: "Kuyruk dolu. Aynı isteği yeniden gönder.",
  engine_failed: "Kayıt durumu belirsiz. Yerel izleme dosyalarını kontrol et.",
  connection: "Bağlantı kesildi. Aynı isteği yeniden gönder.",
};

let active;
let submissions = Promise.resolve();

function formatTime(value) {
  return value ? timeFormat.format(new Date(value)) : "";
}

function makeEntry(command) {
  const packet = { request_id: crypto.randomUUID(), command, slot: slot.value };
  const row = document.createElement("li");
  row.dataset.requestId = packet.request_id;
  const header = document.createElement("div");
  header.className = "transcript-header";
  const phase = document.createElement("span");
  const times = document.createElement("span");
  header.append(phase, times);
  const text = document.createElement("p");
  text.className = "transcript-command";
  text.textContent = command;
  const answer = document.createElement("p");
  answer.className = "transcript-reply";
  row.append(header, text, answer);
  transcript.prepend(row);
  if (transcript.children.length > 20) {
    transcript.lastElementChild.remove();
  }
  return { packet, phase, times, answer, sentAt: new Date().toISOString() };
}

function show(entry, state) {
  const detail = state.error === "reply_expired" ? "Süre doldu" : labels[state.status];
  const text = state.reply_text ?? errors[state.error] ?? (state.status === "failure" ? "İstek tamamlanamadı." : "");
  const preciseSentAt = state.accepted_at ?? entry.sentAt;
  const receiptTime = formatTime(state.received_at);
  entry.phase.textContent = detail;
  entry.times.textContent = formatTime(preciseSentAt) + (receiptTime ? " → " + receiptTime : "");
  entry.answer.textContent = text;
  entry.canRetry = state.error === "connection" || state.error === "queue_full";

  // The transcript owns every reply. Only the latest sent request owns the watch face.
  if (entry !== active) {
    return;
  }
  status.dataset.state = state.status;
  status.textContent = detail;
  lastSent.textContent = entry.packet.command;
  sentAt.textContent = formatTime(preciseSentAt);
  receivedAt.textContent = receiptTime;
  const detailed = /^(?:d-?rapor|detayl[ıi] rapor)$/iu.test(entry.packet.command);
  response.textContent = state.status === "received" && detailed
    ? "Detaylı rapor yerel konuşmada."
    : text || "—";
  response.scrollTop = 0;
  retry.hidden = !entry.canRetry;
}

async function exchange(entry, url, options = {}) {
  const reply = await fetch(url, { ...options, signal: AbortSignal.timeout(3_000) });
  const data = await reply.json();
  const { packet } = entry;
  if (data.request_id !== packet.request_id || data.command !== packet.command ||
      !Object.hasOwn(labels, data.status) || (!reply.ok && data.status !== "failure")) {
    throw new Error("Yanıt eşleşmedi.");
  }
  return data;
}

async function deliver(entry) {
  show(entry, { status: "sending" });
  try {
    const submission = submissions.then(() => exchange(entry, "/shaper", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(entry.packet),
    }));
    submissions = submission.catch(() => {});
    let state = await submission;
    show(entry, state);
    while (state.status === "accepted" || state.status === "pending") {
      await new Promise((resolve) => setTimeout(resolve, 120));
      state = await exchange(entry, "/shaper/reply/" + encodeURIComponent(entry.packet.request_id));
      show(entry, state);
    }
  } catch {
    show(entry, { status: "failure", error: "connection" });
  }
}

function send(command) {
  active = makeEntry(command);
  void deliver(active);
}

for (const button of document.querySelectorAll("[data-command]")) {
  button.addEventListener("click", () => send(button.dataset.command));
}
mic.addEventListener("click", () => speech.showModal());
document.querySelector("#cancel-speech").addEventListener("click", () => speech.close());
document.querySelector("#speech-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const command = speechText.value.trim();
  if (command) {
    speech.close();
    speechText.value = "";
    send(command);
  }
});
retry.addEventListener("click", () => {
  if (active?.canRetry) {
    void deliver(active);
  }
});
