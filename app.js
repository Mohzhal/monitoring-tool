const API_URL = "https://script.google.com/macros/s/AKfycbwM6mRlDwh7G_dl9S36Ocy1tfWbyQ05RK7wlPeJdEiCMYODdZjMpHv-_6bu_Rv3ijKh/exec";

const SLOC_BARU = "1010";
const SLOC_REGRIND = "1080";
const CLOSED_ORDER = ["TECO", "CLSD", "DLV", "CANC", "DLFL"];
const MVT_OUT = ["201", "261"];     // keluar
const MVT_REV = ["202", "262"];     // batal
const MVT_SCRAP = ["551"];          // scrap / NG
const POLL_MS = 20000;              // cek perubahan spreadsheet tiap 20 detik

const state = {
  data: {},
  sig: "",
  lifeM: 1000,
  monitoring: [],
  stock: [],
  slocSummary: [],
  kpi: [],
  notifications: [],
  pending: [],
  history: [],
  mrp: []
};

const $ = id => document.getElementById(id);


/* =====================================================
   HELPER
===================================================== */

function num(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return value;
  const n = Number(String(value).trim().replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

// Semua hitungan memakai satuan 0.001 (integer) agar bebas error floating point.
const milli = v => Math.round(num(v) * 1000);

function fmt(value, digits = 3) {
  return num(value).toLocaleString("id-ID", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

const fmtM = m => fmt(m / 1000);
const text = v => String(v ?? "").trim();
const key = (...p) => p.map(text).join("|");

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  })[c]);
}

function jenisOf(sloc) {
  const s = text(sloc);
  if (s === SLOC_BARU) return "Baru";
  if (s === SLOC_REGRIND) return "Regrind";

  const map = (state.data.SLoc_Map || []).find(r => text(r.SLoc) === s && text(r.Jenis));
  if (map) {
    const j = text(map.Jenis).toLowerCase();
    if (j.startsWith("baru") || j === "new") return "Baru";
    if (j.startsWith("regrind")) return "Regrind";
  }
  return "Tidak dikenal";
}

function jenisBadge(jenis) {
  const cls = jenis === "Baru" ? "type-baru" : jenis === "Regrind" ? "type-regrind" : "type-unknown";
  return `<span class="type-label ${cls}">${esc(jenis)}</span>`;
}

function statusBadge(status, level) {
  const cls = { ok: "status-normal", warning: "status-warning", danger: "status-danger", muted: "status-muted" }[level] || "status-muted";
  return `<span class="status ${cls}">${esc(status)}</span>`;
}

const emptyRow = (cols, msg) => `<tr><td colspan="${cols}" class="empty">${esc(msg)}</td></tr>`;


/* =====================================================
   JSONP
===================================================== */

function fetchJSONP(url) {
  return new Promise((resolve, reject) => {
    const callback = "toolTrack_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
    const script = document.createElement("script");

    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Koneksi server timeout."));
    }, 20000);

    function cleanup() {
      clearTimeout(timeout);
      delete window[callback];
      script.remove();
    }

    window[callback] = response => {
      cleanup();
      resolve(response);
    };

    script.onerror = () => {
      cleanup();
      reject(new Error("Gagal mengambil data Google Sheets."));
    };

    script.src =
      url + (url.includes("?") ? "&" : "?") +
      "callback=" + encodeURIComponent(callback) +
      "&t=" + Date.now();

    document.body.appendChild(script);
  });
}

async function loadData(silent = false) {
  if (!silent) setConnection("Memuat...", false);

  try {
    const response = await fetchJSONP(API_URL);

    if (!response || response.success !== true) {
      throw new Error(response?.message || "Data server tidak valid.");
    }

    // Jangan merusak ketikan cost center yang sedang diisi.
    const ae = document.activeElement;
    if (silent && ae && ae.classList && ae.classList.contains("cc-input")) return;

    const sig = JSON.stringify(response.data || {});

    if (!silent || sig !== state.sig) {
      state.sig = sig;
      state.data = response.data || {};
      processData();
      renderAll();
    }

    setConnection("Terhubung", true);
    $("lastUpdated").textContent = "Sinkron " + new Date().toLocaleTimeString("id-ID") + " (otomatis tiap " + POLL_MS / 1000 + " dtk)";

  } catch (error) {
    console.error(error);

    if (silent) {
      setConnection("Terputus, mencoba lagi...", false);
      return;
    }

    setConnection("Koneksi gagal", false);
    $("monitoringTable").innerHTML = emptyRow(12, error.message);
  }
}

function setConnection(message, connected) {
  $("connectionStatus").textContent = message;
  $("liveDot").style.background = connected ? "#4ade80" : "#f87171";
}

function getConfig(name, fallback = 0) {
  const row = (state.data.Config || []).find(i => text(i.Key).toLowerCase() === name.toLowerCase());
  return row && text(row.Value) !== "" ? num(row.Value) : fallback;
}

function getMapping() {
  const result = {};
  (state.data.Mapping || []).forEach(row => {
    const cc = text(row.Cost_Center);
    if (!cc) return;
    (result[cc] = result[cc] || []).push({
      plant: text(row.Plant),
      sloc: text(row.SLoc),
      machine: text(row.Machine_No),
      workCenter: text(row.Work_Center)
    });
  });
  return result;
}


/* =====================================================
   PROSES DATA
===================================================== */

const mvtKind = m => {
  const v = text(m);
  return MVT_OUT.includes(v) ? "OUT" : MVT_REV.includes(v) ? "REV" : MVT_SCRAP.includes(v) ? "SCRAP" : "OTHER";
};

const mvtLabel = k => ({ OUT: "Keluar", REV: "Batal", SCRAP: "Scrap / NG" })[k] || "-";

// 1 MIGO = 1 pcs fisik (selalu dibulatkan ke atas), walau SAP memotong desimal.
const physicalPcs = q => (num(q) > 0 ? Math.max(1, Math.ceil(num(q) - 1e-9)) : 0);

function processData() {
  const d = state.data;

  const lifeM = Math.max(1, milli(getConfig("Tool_Life", 1)));
  const lowM = milli(getConfig("Low_Threshold", 0.2));
  state.lifeM = lifeM;

  const mapping = getMapping();
  const gi = d.GI_MIGO || [];
  const stocks = (d.Stock_MMBE || []).filter(r => !text(r.Type) || text(r.Type).toLowerCase() === "tool");

  const stockSlocs = {};
  stocks.forEach(r => {
    (stockSlocs[key(r.Material, r.Batch)] = stockSlocs[key(r.Material, r.Batch)] || new Set()).add(text(r.SLoc));
  });

  /* ---- Cost center dari Web_Input (satu-satunya data yang diinput user) ---- */

  const ccByLine = {};
  const ccByDoc = {};

  (d.Web_Input || []).forEach(r => {
    const t = text(r.Type).toUpperCase();
    if (t && !["CC", "OUT"].includes(t)) return;

    const cc = text(r.Cost_Center);
    const doc = text(r.Doc_No);
    if (!cc || !doc) return;

    const v = { cc, time: text(r.Input_Time), sloc: text(r.SLoc) };

    if (text(r.Material) && text(r.Batch)) ccByLine[key(doc, r.Material, r.Batch)] = v;
    else ccByDoc[doc] = v;
  });

  const findCC = (doc, material, batch) =>
    ccByLine[key(doc, material, batch)] || ccByDoc[text(doc)] || null;

  /* ---- Baris MIGO dari SAP (GI_MIGO) ---- */

  const lines = gi.map(r => {
    const kind = mvtKind(r.Mvt);
    const doc = text(r.Doc_No);
    const material = text(r.Material);
    const batch = text(r.Batch);

    let a = findCC(doc, material, batch);
    if (!a && text(r.Ref_Doc)) a = findCC(r.Ref_Doc, material, batch);   // batal ikut CC dokumen asal

    let sloc = text(r.SLoc) || (a && a.sloc) || "";
    if (!sloc) {
      const set = stockSlocs[key(material, batch)];
      if (set && set.size === 1) sloc = [...set][0];
    }

    return {
      time: (text(r.Posting_Date) + " " + text(r.Posting_Time)).trim(),
      mvt: text(r.Mvt),
      kind, doc, material, batch, sloc,
      jenis: jenisOf(sloc),
      qtyM: milli(r.Qty),
      pcs: kind === "OUT" || kind === "REV" ? physicalPcs(r.Qty) : 0,
      cc: a ? a.cc : "",
      ccTime: a ? a.time : ""
    };
  });

  /* ---- Scrap / NG dari SAP menutup batch ---- */

  const scrap = {};
  lines.filter(l => l.kind === "SCRAP").forEach(l => { scrap[key(l.material, l.sloc, l.batch)] = l.time; });

  /* ---- Stock per Material + SLoc + Batch ---- */

  const stockMap = {};
  stocks.forEach(r => {
    stockMap[key(r.Material, r.SLoc, r.Batch)] = {
      plant: text(r.Plant),
      sloc: text(r.SLoc),
      material: text(r.Material),
      batch: text(r.Batch),
      stockSAPm: milli(r.Stock_SAP),
      fisik: num(r.Fisik_Gudang)
    };
  });

  /* ---- Grup: Material + SLoc + Batch + Cost_Center ---- */

  const groups = {};

  lines.forEach(l => {
    if (l.kind !== "OUT" && l.kind !== "REV") return;

    const sign = l.kind === "OUT" ? 1 : -1;
    const gk = key(l.material, l.sloc, l.batch, l.cc);

    const g = groups[gk] || (groups[gk] = {
      material: l.material, sloc: l.sloc, batch: l.batch, cc: l.cc, usedM: 0, pcs: 0
    });

    g.usedM += sign * l.qtyM;
    g.pcs += sign * l.pcs;
  });

  const rows = Object.values(groups).map(g => {
    const map = (mapping[g.cc] || [])[0] || {};
    const st = stockMap[key(g.material, g.sloc, g.batch)];
    const closed = !!scrap[key(g.material, g.sloc, g.batch)];
    const usedM = Math.max(0, g.usedM);

    let remM = 0;
    if (!closed && usedM > 0) {
      const r = usedM % lifeM;
      remM = r === 0 ? 0 : lifeM - r;
    }

    let status = "Normal", level = "ok";
    if (!g.sloc) { status = "SLoc kosong"; level = "danger"; }
    else if (closed) { status = "NG / Scrap"; level = "danger"; }
    else if (!g.cc) { status = "CC belum diisi"; level = "danger"; }
    else if (usedM === 0) { status = "Dibatalkan"; level = "muted"; }
    else if (remM === 0) { status = "Habis"; level = "muted"; }
    else if (remM <= lowM) { status = "Perhatian"; level = "warning"; }

    return {
      ...g,
      usedM, closed,
      pcs: Math.max(0, g.pcs),
      jenis: jenisOf(g.sloc),
      plant: map.plant || st?.plant || "",
      machine: map.machine || "",
      remM,
      stockSAPm: st?.stockSAPm ?? 0,
      fisik: st?.fisik ?? 0,
      missingStock: !st,
      status, level
    };
  });

  rows.sort((a, b) =>
    (!a.cc) - (!b.cc) ||
    (b.remM > 0) - (a.remM > 0) ||
    a.material.localeCompare(b.material) ||
    a.cc.localeCompare(b.cc) ||
    a.batch.localeCompare(b.batch)
  );

  state.monitoring = rows;
  state.stock = Object.values(stockMap);

  state.pending = lines
    .filter(l => (l.kind === "OUT" || l.kind === "REV") && !l.cc)
    .sort((a, b) => b.time.localeCompare(a.time));

  state.history = lines.slice().sort((a, b) => b.time.localeCompare(a.time));

  buildMRP(stocks, lifeM);

  /* ---- Ringkasan SLoc ---- */

  const sum = {};
  const slot = s => sum[s] || (sum[s] = { sloc: s, batches: new Set(), sapM: 0, fisik: 0, usedM: 0 });

  state.stock.forEach(s => {
    const x = slot(s.sloc);
    x.batches.add(key(s.material, s.batch));
    x.sapM += s.stockSAPm;
    x.fisik += s.fisik;
  });
  rows.forEach(r => { slot(r.sloc).usedM += r.usedM; });

  state.slocSummary = Object.values(sum).sort((a, b) => a.sloc.localeCompare(b.sloc));

  /* ---- Notifikasi (lonceng) ---- */

  const notes = [];
  const add = (level, title, o, detail) => notes.push({
    level, title,
    material: o.material || "", batch: o.batch || "", sloc: o.sloc || "", cc: o.cc || "",
    detail
  });

  state.pending.forEach(l =>
    add("danger", "Cost center belum terisi", l,
      `MIGO ${l.doc} • ${l.time} • ${mvtLabel(l.kind)} ${fmtM(l.qtyM)}`)
  );

  rows.forEach(r => {
    if (!r.sloc) add("danger", "SLoc tidak ditemukan", r, "Isi kolom SLoc di GI_MIGO.");
    else if (r.jenis === "Tidak dikenal") add("warning", "Jenis tidak dikenal", r, `SLoc ${r.sloc} bukan 1010 (Baru) / 1080 (Regrind).`);
    if (r.sloc && r.missingStock) add("warning", "Batch tidak ada di Stock_MMBE", r, "Periksa kombinasi Material / SLoc / Batch.");
    if (r.closed) add("danger", "Batch NG / Scrap (SAP)", r, "Batch ditutup, tidak direkomendasikan lagi.");
    if (r.level === "warning") add("warning", "Sisa umur hampir habis", r, `Sisa ${fmtM(r.remM)}`);
  });

  state.mrp.filter(m => m.order > 0).forEach(m =>
    add("danger", "Order tool segera", { material: m.material }, `Saran order ${m.order} pcs (net ${fmtM(m.netM)}).`)
  );

  const rank = { danger: 0, warning: 1 };
  state.notifications = notes.sort((a, b) => rank[a.level] - rank[b.level]);

  /* ---- KPI ---- */

  const open = rows.filter(r => r.cc && r.remM > 0 && !r.closed);

  state.kpi = [
    ["Total Material", new Set(rows.map(r => r.material)).size, "Material yang pernah keluar"],
    ["Total Batch", new Set(rows.map(r => key(r.material, r.sloc, r.batch))).size, "Material · SLoc · Batch"],
    ["Pcs Fisik Keluar", fmt(rows.reduce((s, r) => s + r.pcs, 0), 0), "Dibulatkan: 1 MIGO = 1 pcs"],
    ["Qty BOM Terpakai (SAP)", fmtM(rows.reduce((s, r) => s + r.usedM, 0)), "Desimal sesuai SAP"],
    ["Batch Masih Ada Sisa", open.length, "Tool masih punya sisa umur"],
    ["MIGO Belum Ada CC", state.pending.length, "Klik ikon pensil di tabel", state.pending.length ? "kpi-danger" : ""],
    ["Order Tool Segera", state.mrp.filter(m => m.order > 0).length, "Dari MRP Suggestion", state.mrp.some(m => m.order > 0) ? "kpi-danger" : ""],
    ["Notifikasi Aktif", notes.length, "Klik ikon lonceng", notes.length ? "kpi-warning" : ""]
  ];
}

function buildMRP(stocks, lifeM) {
  const d = state.data;

  const bom = {};
  (d.BOM_Data || []).forEach(r => {
    const part = text(r.Part_No), mat = text(r.Material);
    if (!part || !mat) return;
    (bom[part] = bom[part] || []).push({ material: mat, q: num(r.Qty_BOM) });
  });

  const demand = {};
  (d.Prod_Order || []).forEach(o => {
    if (CLOSED_ORDER.includes(text(o.Status).toUpperCase())) return;
    const open = Math.max(0, num(o.Order_Qty) - num(o.Qty_Confirmed));
    (bom[text(o.Part_No)] || []).forEach(b => {
      demand[b.material] = (demand[b.material] || 0) + open * b.q;
    });
  });

  const stockBy = {};
  stocks.forEach(r => {
    const m = text(r.Material);
    const x = stockBy[m] || (stockBy[m] = { baru: 0, regrind: 0 });
    if (text(r.SLoc) === SLOC_BARU) x.baru += milli(r.Stock_SAP);
    if (text(r.SLoc) === SLOC_REGRIND) x.regrind += milli(r.Stock_SAP);
  });

  const master = {};
  (d.Material_MRP || []).forEach(r => { if (text(r.Material)) master[text(r.Material)] = r; });

  const materials = [...new Set([...Object.keys(master), ...Object.keys(demand)])];

  state.mrp = materials.map(material => {
    const mr = master[material] || {};
    const st = stockBy[material] || { baru: 0, regrind: 0 };

    const demandM = Math.ceil((demand[material] || 0) * 1000 - 1e-6);
    const totalM = st.baru + st.regrind;
    const safetyM = milli(mr.Safety_Stock);
    const netM = Math.max(0, demandM + safetyM - totalM);
    const moq = Math.max(1, Math.ceil(num(mr.MOQ)) || 1);
    const pcs = Math.ceil(netM / lifeM);
    const order = pcs > 0 ? Math.ceil(pcs / moq) * moq : 0;

    return {
      material,
      desc: text(mr.Description),
      demandM, baruM: st.baru, regM: st.regrind, totalM, safetyM, netM, moq, order,
      status: order > 0 ? "ORDER SEGERA" : "AMAN"
    };
  }).sort((a, b) => (b.order > 0) - (a.order > 0) || a.material.localeCompare(b.material));
}


/* =====================================================
   RENDER
===================================================== */

function renderAll() {
  renderSLocFilter();
  renderKPI();
  renderSLocSummary();
  renderMonitoring();
  renderMRP();
  renderNotifications();
  renderHistory();
  renderCCList();

  const n = state.notifications.length;
  $("bellCount").textContent = n;
  $("bellCount").classList.toggle("hidden", n === 0);
  $("pendingCount").textContent = state.pending.length;
  $("pendingCount").classList.toggle("hidden", state.pending.length === 0);
  $("mrpCount").textContent = state.mrp.filter(m => m.order > 0).length;

  reportHeight();
}

function renderSLocFilter() {
  const select = $("slocFilter");
  const current = select.value;

  const slocs = [...new Set([
    SLOC_BARU, SLOC_REGRIND,
    ...state.monitoring.map(r => r.sloc).filter(Boolean),
    ...state.stock.map(r => r.sloc).filter(Boolean)
  ])].sort();

  select.innerHTML =
    '<option value="">Semua SLoc</option>' +
    slocs.map(s => `<option value="${esc(s)}">${esc(s)} — ${esc(jenisOf(s))}</option>`).join("");

  select.value = slocs.includes(current) ? current : "";
}

function renderKPI() {
  $("kpiCards").innerHTML = state.kpi.map(([label, value, note, tone]) => `
    <div class="kpi ${tone || ""}">
      <span class="kpi-label">${esc(label)}</span>
      <strong>${esc(value)}</strong>
      <span class="kpi-note">${esc(note)}</span>
    </div>
  `).join("");
}

function renderSLocSummary() {
  if (!state.slocSummary.length) {
    $("slocTable").innerHTML = emptyRow(6, "Belum ada stok.");
    return;
  }

  $("slocTable").innerHTML = state.slocSummary.map(x => `
    <tr>
      <td><strong>${esc(x.sloc || "(kosong)")}</strong></td>
      <td>${jenisBadge(jenisOf(x.sloc))}</td>
      <td class="num">${x.batches.size}</td>
      <td class="num">${fmtM(x.sapM)}</td>
      <td class="num">${fmt(x.fisik, 0)}</td>
      <td class="num">${fmtM(x.usedM)}</td>
    </tr>
  `).join("");
}

function filteredMonitoring() {
  const q = $("searchInput").value.toLowerCase().trim();
  const sloc = $("slocFilter").value;
  const jenis = $("typeFilter").value;
  const status = $("statusFilter").value;

  return state.monitoring.filter(r => {
    const hay = [r.material, r.batch, r.sloc, r.cc, r.jenis].join(" ").toLowerCase();

    return (
      hay.includes(q) &&
      (!sloc || r.sloc === sloc) &&
      (!jenis || r.jenis === jenis) &&
      (!status ||
        (status === "open" ? r.remM > 0 && !r.closed : r.status === status))
    );
  });
}

const PENCIL = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

function ccMissingCell() {
  return `<span class="cc-missing">(belum diisi)</span> <button class="icon-btn edit-cc" title="Tambah cost center" aria-label="Tambah cost center">${PENCIL}</button>`;
}

function openCCEditor(tr) {
  tr.querySelector(".cc-cell").innerHTML =
    '<input class="cc-input" list="ccList" placeholder="Cost center"> ' +
    '<button class="icon-btn save-cc" title="Simpan" aria-label="Simpan">✓</button> ' +
    '<button class="icon-btn cancel-cc" title="Batal" aria-label="Batal">✕</button>';
  tr.querySelector(".cc-input").focus();
}

function renderMonitoring() {
  const rows = filteredMonitoring();

  if (!rows.length) {
    $("monitoringTable").innerHTML = emptyRow(12, "Tidak ada data.");
    reportHeight();
    return;
  }

  $("monitoringTable").innerHTML = rows.map(r => {
    const fisikM = Math.round(r.fisik * 1000);
    const diffM = r.stockSAPm - fisikM;

    return `
    <tr data-mat="${esc(r.material)}" data-sloc="${esc(r.sloc)}" data-batch="${esc(r.batch)}">
      <td><strong>${esc(r.material)}</strong></td>
      <td>${esc(r.batch)}</td>
      <td>${esc(r.sloc || "-")}</td>
      <td>${jenisBadge(r.jenis)}</td>
      <td class="cc-cell">${r.cc ? esc(r.cc) : ccMissingCell()}</td>
      <td class="num">${fmt(r.pcs, 0)}</td>
      <td class="num">${fmtM(r.usedM)}</td>
      <td class="num"><strong>${fmtM(r.remM)}</strong></td>
      <td class="num">${r.missingStock ? "-" : fmtM(r.stockSAPm)}</td>
      <td class="num">${r.missingStock ? "-" : fmt(r.fisik, 0)}</td>
      <td class="num ${r.missingStock ? "" : diffM === 0 ? "" : "diff"}">${r.missingStock ? "-" : fmtM(diffM)}</td>
      <td>${statusBadge(r.status, r.level)}</td>
    </tr>`;
  }).join("");

  reportHeight();
}

function renderMRP() {
  if (!state.mrp.length) {
    $("mrpTable").innerHTML = emptyRow(11, "Isi tab Material_MRP / BOM_Data / Prod_Order di Google Sheets.");
    return;
  }

  $("mrpTable").innerHTML = state.mrp.map(m => `
    <tr class="${m.order > 0 ? "row-order" : ""}">
      <td><strong>${esc(m.material)}</strong></td>
      <td>${esc(m.desc || "-")}</td>
      <td class="num">${fmtM(m.demandM)}</td>
      <td class="num">${fmtM(m.baruM)}</td>
      <td class="num">${fmtM(m.regM)}</td>
      <td class="num">${fmtM(m.totalM)}</td>
      <td class="num">${fmtM(m.safetyM)}</td>
      <td class="num">${fmtM(m.netM)}</td>
      <td class="num">${m.moq}</td>
      <td class="num"><strong>${m.order}</strong></td>
      <td>${statusBadge(m.status, m.order > 0 ? "danger" : "ok")}</td>
    </tr>
  `).join("");
}

function renderNotifications() {
  if (!state.notifications.length) {
    $("notificationTable").innerHTML = emptyRow(7, "Tidak ada notifikasi.");
    return;
  }

  $("notificationTable").innerHTML = state.notifications.map(n => `
    <tr>
      <td>${statusBadge(n.level === "danger" ? "Kritis" : "Perhatian", n.level)}</td>
      <td><strong>${esc(n.title)}</strong></td>
      <td>${esc(n.material || "-")}</td>
      <td>${esc(n.batch || "-")}</td>
      <td>${esc(n.sloc || "-")}</td>
      <td>${esc(n.cc || "-")}</td>
      <td>${esc(n.detail)}</td>
    </tr>
  `).join("");
}

function renderHistory() {
  const rows = state.history.slice(0, 100);

  if (!rows.length) {
    $("historyTable").innerHTML = emptyRow(11, "Belum ada transaksi.");
    return;
  }

  $("historyTable").innerHTML = rows.map(r => `
    <tr>
      <td>${esc(r.time)}</td>
      <td>${esc(mvtLabel(r.kind))} (${esc(r.mvt)})</td>
      <td>${esc(r.doc || "-")}</td>
      <td>${esc(r.material)}</td>
      <td>${esc(r.batch)}</td>
      <td>${esc(r.sloc || "-")}</td>
      <td>${jenisBadge(r.jenis)}</td>
      <td class="num">${fmtM(r.qtyM)}</td>
      <td class="num">${r.kind === "OUT" || r.kind === "REV" ? (r.kind === "REV" ? "-" : "") + r.pcs : "-"}</td>
      <td>${r.cc ? esc(r.cc) : (r.kind === "OUT" || r.kind === "REV" ? '<span class="cc-missing">(belum diisi)</span>' : "-")}</td>
      <td>${esc(r.ccTime || "-")}</td>
    </tr>
  `).join("");
}

function renderCCList() {
  const ccs = [...new Set((state.data.Mapping || []).map(r => text(r.Cost_Center)).filter(Boolean))];
  $("ccList").innerHTML = ccs.map(c => `<option value="${esc(c)}">`).join("");
}


/* =====================================================
   INPUT COST CENTER (satu-satunya input dari web)
===================================================== */

function setFormMsg(message, ok) {
  const el = $("formMsg");
  el.textContent = message;
  el.className = "form-msg " + (ok ? "ok" : "err");
}

async function saveCC(tr) {
  const input = tr.querySelector(".cc-input");
  const cc = text(input.value);

  if (!cc) {
    setFormMsg("Isi cost center terlebih dahulu.", false);
    input.focus();
    return;
  }

  // Semua dokumen MIGO pada baris ini (Material + SLoc + Batch) yang belum punya CC.
  const targets = state.pending.filter(l =>
    l.material === tr.dataset.mat && l.sloc === tr.dataset.sloc && l.batch === tr.dataset.batch
  );

  if (!targets.length) {
    setFormMsg("Tidak ada MIGO tanpa cost center pada baris ini.", false);
    return;
  }

  tr.querySelectorAll("input, button").forEach(el => { el.disabled = true; });
  setFormMsg(`Menyimpan ${targets.length} MIGO...`, true);

  let saved = 0;

  try {
    for (const l of targets) {
      const payload = {
        Type: "CC",
        Doc_No: l.doc,
        Cost_Center: cc,
        Material: l.material,
        Batch: l.batch,
        SLoc: l.sloc,
        Sumber: "Web"
      };

      const res = await fetchJSONP(
        API_URL + "?action=addInput&payload=" + encodeURIComponent(JSON.stringify(payload))
      );

      if (!res || res.success !== true) {
        throw new Error(res?.message || "Gagal menyimpan.");
      }

      saved++;
    }

    setFormMsg(`Cost center ${cc} tersimpan untuk ${saved} MIGO.`, true);

  } catch (error) {
    setFormMsg(`${error.message}${saved ? " (" + saved + " MIGO sudah tersimpan)" : ""}`, false);
  }

  tr.querySelector(".cc-input")?.blur();
  document.activeElement?.blur?.();
  await loadData(false);
}


/* =====================================================
   EXPORT CSV
===================================================== */

function downloadCSV(filename, headers, rows) {
  const csv = [headers, ...rows]
    .map(r => r.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(";"))
    .join("\n");

  const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportMonitoring() {
  downloadCSV(
    "ToolTrack-Monitoring.csv",
    ["Material", "Batch", "SLoc", "Jenis", "Cost Center", "Pcs Fisik", "Umur Terpakai", "Sisa Umur", "Stock SAP", "Fisik Gudang", "Selisih SAP - Fisik", "Status"],
    filteredMonitoring().map(r => [
      r.material, r.batch, r.sloc, r.jenis, r.cc, r.pcs,
      r.usedM / 1000, r.remM / 1000,
      r.missingStock ? "" : r.stockSAPm / 1000,
      r.missingStock ? "" : r.fisik,
      r.missingStock ? "" : (r.stockSAPm - Math.round(r.fisik * 1000)) / 1000,
      r.status
    ])
  );
}

function exportMRP() {
  downloadCSV(
    "ToolTrack-MRP-Suggestion.csv",
    ["Material", "Deskripsi", "Total Demand", "Stock 1010 (Baru)", "Stock 1080 (Regrind)", "Total Stock", "Safety Stock", "Net Requirement", "MOQ", "Saran Order (pcs)", "Status"],
    state.mrp.map(m => [
      m.material, m.desc, m.demandM / 1000, m.baruM / 1000, m.regM / 1000, m.totalM / 1000,
      m.safetyM / 1000, m.netM / 1000, m.moq, m.order, m.status
    ])
  );
}


/* =====================================================
   IFRAME (portal B2E) & INIT
===================================================== */

function reportHeight() {
  if (window.parent === window) return;
  parent.postMessage({
    type: "tooltrack:height",
    height: document.documentElement.scrollHeight
  }, "*");
}

function switchTab(name) {
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-" + name));
  reportHeight();
}

document.addEventListener("DOMContentLoaded", () => {
  $("currentDate").textContent = new Date().toLocaleDateString("id-ID", {
    weekday: "long", day: "2-digit", month: "long", year: "numeric"
  });

  document.querySelectorAll(".tab").forEach(t => t.addEventListener("click", () => switchTab(t.dataset.tab)));

  $("refreshBtn").addEventListener("click", () => loadData(false));
  $("searchInput").addEventListener("input", renderMonitoring);
  ["slocFilter", "typeFilter", "statusFilter"].forEach(id => $(id).addEventListener("change", renderMonitoring));
  $("exportBtn").addEventListener("click", exportMonitoring);
  $("exportMrpBtn").addEventListener("click", exportMRP);

  // Lonceng notifikasi
  const panel = $("bellPanel");
  $("bellBtn").addEventListener("click", e => {
    e.stopPropagation();
    panel.classList.toggle("hidden");
    reportHeight();
  });
  document.addEventListener("click", e => {
    if (!panel.contains(e.target)) panel.classList.add("hidden");
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") panel.classList.add("hidden");
  });

  // Ikon pensil di tabel monitoring: tambah cost center
  $("monitoringTable").addEventListener("click", e => {
    const tr = e.target.closest("tr");
    if (!tr) return;

    if (e.target.closest(".edit-cc")) openCCEditor(tr);
    else if (e.target.closest(".save-cc")) saveCC(tr);
    else if (e.target.closest(".cancel-cc")) renderMonitoring();
  });
  $("monitoringTable").addEventListener("keydown", e => {
    if (!e.target.classList.contains("cc-input")) return;
    if (e.key === "Enter") saveCC(e.target.closest("tr"));
    if (e.key === "Escape") renderMonitoring();
  });

  if (window.ResizeObserver) new ResizeObserver(reportHeight).observe(document.body);
  window.addEventListener("resize", reportHeight);

  loadData(false);
});

// Sinkron otomatis dengan Google Sheets (polling).
setInterval(() => {
  if (document.visibilityState === "visible") loadData(true);
}, POLL_MS);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") loadData(true);
});