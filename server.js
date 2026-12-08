import express from "express";
import crypto from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import { readFileSync, writeFileSync, existsSync } from "fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const SC_TOKEN = process.env.SC_API_TOKEN || "";
const SC_BASE = "https://api.safetyculture.io";

/* ── Improvements storage
   Render's free plan wipes the local disk on every redeploy, so when
   GIST_ID + GITHUB_TOKEN are set the list is kept in a private GitHub Gist
   (versioned, survives redeploys). Without them it falls back to the local
   file, exactly as before. */
const IMPROVEMENTS_FILE = path.join(__dirname, "data", "improvements.json");
const GIST_ID = process.env.GIST_ID || "";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GIST_FILE = "improvements.json";
const useGist = !!(GIST_ID && GITHUB_TOKEN);
let storageStatus = { mode: useGist ? "gist" : "local", lastSaveOk: null, lastError: null };

const gistHeaders = () => ({
  "Authorization": `Bearer ${GITHUB_TOKEN}`,
  "Accept": "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "av-sla-dashboard",
});

function loadLocalImprovements() {
  try { if (existsSync(IMPROVEMENTS_FILE)) return JSON.parse(readFileSync(IMPROVEMENTS_FILE, "utf8")); } catch {}
  return [];
}

async function loadImprovements() {
  if (!useGist) return loadLocalImprovements();
  try {
    const r = await fetch(`https://api.github.com/gists/${GIST_ID}`, { headers: gistHeaders() });
    if (!r.ok) throw new Error(`Gist read failed: HTTP ${r.status}`);
    const g = await r.json();
    const f = g.files && g.files[GIST_FILE];
    if (!f || !f.content || !f.content.trim() || f.content.trim() === "[]") {
      // Empty gist: seed it from the copy in the repo so nothing is lost.
      const seed = loadLocalImprovements();
      if (seed.length) await pushToGist(seed);
      return seed;
    }
    let content = f.content;
    if (f.truncated && f.raw_url) content = await (await fetch(f.raw_url, { headers: gistHeaders() })).text();
    return JSON.parse(content);
  } catch (e) {
    console.error("Improvements: could not read gist, using local file.", e.message);
    storageStatus.lastError = e.message;
    return loadLocalImprovements();
  }
}

async function pushToGist(data) {
  const r = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
    method: "PATCH",
    headers: { ...gistHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ files: { [GIST_FILE]: { content: JSON.stringify(data, null, 2) } } }),
  });
  if (!r.ok) throw new Error(`Gist save failed: HTTP ${r.status}`);
}

// Saves run one at a time, always writing the latest list.
let saveChain = Promise.resolve();
function saveImprovements(data) {
  try { writeFileSync(IMPROVEMENTS_FILE, JSON.stringify(data, null, 2)); } catch {}
  if (!useGist) return saveChain;
  saveChain = saveChain.then(() => pushToGist(improvements))
    .then(() => { storageStatus.lastSaveOk = new Date().toISOString(); storageStatus.lastError = null; })
    .catch(e => { console.error("Improvements:", e.message); storageStatus.lastError = e.message; });
  return saveChain;
}
let improvements = [];

let bankHolidays = new Set();
let bhLoaded = false;
async function loadBankHolidays() {
  if (bhLoaded) return;
  try {
    const r = await fetch("https://www.gov.uk/bank-holidays.json");
    const j = await r.json();
    (j["england-and-wales"]?.events || []).forEach(e => bankHolidays.add(e.date));
    bhLoaded = true;
  } catch {}
}

const CONFIG = {
  companyName: "Grant Thornton UK",
  reportStartDate: "2026-05-08T00:00:00Z",
  targets: { "Room Down": 8, "Partial Fault": 24, Routine: 120 },
  responseTargets: { email: 4, telephone: 1, hcReport: 120 },
  workdayStart: 8, workdayEnd: 18,
  hcvVisits: {
    Birmingham:2, Bristol:1, Cambridge:2, Cardiff:1, Colchester:1,
    Edinburgh:2, Gatwick:1, Glasgow:2, Leeds:2, Leicester:2,
    Liverpool:2, Manchester:2, "Milton Keynes":1, Oxford:2,
    Reading:2, Sheffield:1, Southampton:2,
  },
  callOutAllocation: {
    Birmingham:2, Bristol:2, Cambridge:2, Cardiff:1, Colchester:1,
    Edinburgh:2, Gatwick:2, Glasgow:2, Leeds:2, Leicester:1,
    Liverpool:2, Manchester:2, "Milton Keynes":2, Oxford:1,
    Reading:2, Sheffield:2, Southampton:1,
  },
  offices: ["Birmingham","Bristol","Cambridge","Cardiff","Colchester","Edinburgh","Gatwick","Glasgow","Leeds","Leicester","Liverpool","Manchester","Milton Keynes","Oxford","Reading","Sheffield","Southampton"],
  issueCategoryId: "c3a2c651-8e31-4c10-a0eb-eae123f15f18",
  healthCheckTemplateId: "template_58624410208f4025b0757d47d04008d1",
  officeHCVTemplateId:   "template_a68b6c7b138e438f89c8706ff3b7ea37",
  warrantyLabel:        "Warranty Call Out",
  clientDelayLabel:     "Client Delay",
  remoteResolutionLabel:"Remote Resolution",
  faultLabels:          ["Room Down","Partial Fault","Routine"],
  siteVisitLabels:      ["Hardware Replacement","Re-Cabling","Re-Configuration","Consumable","No Fault Found","HCV Completed"],
  resolutionLabels:     ["Hardware Replacement","Re-Cabling","Re-Configuration","Consumable","No Fault Found","HCV Completed","Remote Resolution"],
  labelIds: {
    clientDelay:      "48226bf8-50f9-4c3a-a934-6dd6b6cca5ba",
    remoteResolution: "f26c5433-7619-4cec-8e60-e8c9fed01a37",
    warrantyCallOut:  "d1430b07-add5-4f4d-820f-e1219fc945d9",
  },
};

const TOTAL_CALLOUT_ALLOC = Object.values(CONFIG.callOutAllocation).reduce((a,b)=>a+b,0);
const FAULTS = ["Room Down","Partial Fault","Routine"];

function ukHour(dt) {
  const s = dt.toLocaleString("en-GB", { timeZone:"Europe/London", hour:"2-digit", minute:"2-digit", hour12:false });
  const [h, m] = s.split(":").map(Number);
  return h + m/60;
}
function ukDateKey(dt) {
  return dt.toLocaleDateString("en-GB", { timeZone:"Europe/London", year:"numeric", month:"2-digit", day:"2-digit" })
    .split("/").reverse().join("-");
}
function isWorkday(dt) {
  const dow = new Date(dt.toLocaleString("en-US", { timeZone:"Europe/London" })).getDay();
  if (dow === 0 || dow === 6) return false;
  return !bankHolidays.has(ukDateKey(dt));
}
function nextBusinessOpen(dt) {
  const S = CONFIG.workdayStart, E = CONFIG.workdayEnd;
  const d = new Date(dt);
  const h = ukHour(d);
  if (isWorkday(d) && h >= S && h < E) return d;
  if (isWorkday(d) && h < S) {
    const dateStr = ukDateKey(d);
    const clamped = new Date(`${dateStr}T00:00:00`);
    const testH = ukHour(clamped);
    clamped.setTime(clamped.getTime() + (S - testH) * 3600000);
    return clamped;
  }
  const next = new Date(d);
  next.setTime(next.getTime() + 24*3600000);
  const nextDateStr = ukDateKey(next);
  const nextDay = new Date(`${nextDateStr}T00:00:00Z`);
  for (let offset = 0; offset <= 6; offset++) {
    const try_ = new Date(nextDay.getTime() + offset * 24*3600000);
    if (isWorkday(try_)) {
      const h0 = ukHour(try_);
      try_.setTime(try_.getTime() + (S - h0) * 3600000);
      return try_;
    }
  }
  return next;
}
function businessHoursBetween(startISO, endISO) {
  if (!startISO || !endISO) return null;
  const start = nextBusinessOpen(new Date(startISO));
  const end   = new Date(endISO);
  if (end <= start) return 0;
  const S = CONFIG.workdayStart, E = CONFIG.workdayEnd;
  let total = 0;
  const startDateKey = ukDateKey(start);
  const endDateKey   = ukDateKey(end);
  const cur = new Date(start); cur.setUTCHours(0,0,0,0);
  const endDay = new Date(end); endDay.setUTCHours(0,0,0,0);
  while (cur <= endDay) {
    const curKey = ukDateKey(cur);
    if (isWorkday(cur)) {
      let ds = S, de = E;
      if (curKey === startDateKey) { const h=ukHour(start); ds=Math.max(S,Math.min(E,h)); }
      if (curKey === endDateKey)   { const h=ukHour(end);   de=Math.max(S,Math.min(E,h)); }
      if (de > ds) total += de - ds;
    }
    cur.setUTCDate(cur.getUTCDate()+1);
  }
  return +total.toFixed(2);
}

const mKey = d => { const x=new Date(d); return `${x.getFullYear()}-${String(x.getMonth()+1).padStart(2,"0")}`; };
const now  = () => new Date();

function last6Months(anchorKey=null) {
  // 6 months ending at anchorKey ("YYYY-MM"), or at the current month
  const base = anchorKey ? new Date(+anchorKey.slice(0,4), +anchorKey.slice(5,7)-1, 1) : now();
  const out = [];
  for (let i=5;i>=0;i--) {
    const m = new Date(base.getFullYear(), base.getMonth()-i, 1);
    out.push({ key:mKey(m), label:m.toLocaleDateString("en-GB",{month:"short",year:"2-digit"}) });
  }
  return out;
}
function matchOffice(s) {
  if (!s) return "Other";
  const sl = s.toLowerCase();
  for (const o of CONFIG.offices) { if (sl.includes(o.toLowerCase())) return o; }
  return s;
}
function pick(o, keys) {
  for (const k of keys) if (o[k]!=null && o[k]!=="") return o[k];
  return null;
}
function parseActionLabels(labelStr) {
  if (!labelStr) return [];
  try {
    const fixed = "[" + labelStr.split("}|{").join("},{").replace(/\|/g, ",") + "]";
    const arr = JSON.parse(fixed);
    return arr.map(l => l.label_name || l.labelName || "").filter(Boolean);
  } catch {
    const names = [];
    const re = /"label_name"\s*[:|,]\s*"([^"]+)"/g;
    let m;
    while ((m = re.exec(labelStr)) !== null) names.push(m[1]);
    return names;
  }
}
function matchIssueToActions(issue, actions) {
  const ref = (issue.title || "").split(/[\s-]/)[0].trim();
  if (!ref || ref.length < 3) return [];
  return actions.filter(a => {
    const t = (a.title || "");
    return t === ref || t.startsWith(ref + " ") || t.startsWith(ref + "-") || t.startsWith(ref + " -");
  });
}

async function scFetch(p) {
  const r = await fetch(`${SC_BASE}${p}`, { headers:{ Authorization:`Bearer ${SC_TOKEN}`, Accept:"application/json" } });
  if (!r.ok) throw new Error(`SC ${p} -> ${r.status}`);
  return r.json();
}
async function pullFeed(p) {
  let url=p, rows=[], guard=0;
  while (url && guard<200) {
    guard++;
    const j = await scFetch(url);
    rows.push(...(j.data||[]));
    url = j.metadata?.next_page || null;
  }
  return rows;
}

async function buildLiveReport(reportingMonthKey=null) {
  await loadBankHolidays();
  const start = new Date(CONFIG.reportStartDate);
  const allIssues = await pullFeed(`/feed/issues`).catch(()=>[]);
  const issues = allIssues.filter(i =>
    i.category_id === CONFIG.issueCategoryId &&
    new Date(i.created_at||0) >= start
  );
  const allActions = await pullFeed(`/feed/actions`).catch(()=>[]);
  const cases = issues.map(issue => {
    const matchedActions = matchIssueToActions(issue, allActions);
    const labels = matchedActions.flatMap(a => parseActionLabels(a.action_label));
    const fault            = labels.find(l => FAULTS.includes(l)) || "Routine";
    const resolution       = labels.find(l => CONFIG.resolutionLabels.includes(l)) || null;
    const clientDelay      = labels.includes(CONFIG.clientDelayLabel);
    const remoteResolution = labels.includes(CONFIG.remoteResolutionLabel);
    const warranty         = labels.includes(CONFIG.warrantyLabel);
    const siteVisit        = !remoteResolution && labels.some(l => CONFIG.siteVisitLabels.includes(l));
    const occurredAt  = issue.occurred_at || issue.created_at;
    const respondedAt = issue.created_at;
    const firstAction = matchedActions[0] || null;
    const siteVisitAt = firstAction?.created_at || null;
    const resolvedAt  = firstAction?.completed_at || null;
    const isClosed    = !!(resolvedAt || issue.status === "CLOSED" || issue.completed_at);
    const closedAt    = issue.completed_at || resolvedAt || null;
    const responseHrs  = businessHoursBetween(occurredAt, respondedAt);
    // Remote-resolved cases had no site visit, so no time-to-site
    const siteVisitHrs = (siteVisitAt && !remoteResolution) ? businessHoursBetween(occurredAt, siteVisitAt) : null;
    const resolutionHrs = resolvedAt ? businessHoursBetween(occurredAt, resolvedAt) : null;
    return { id:issue.id, title:issue.title||"Issue", fault, contactMethod:"Unknown",
             status:isClosed?"Closed":"Open", occurredAt, respondedAt, siteVisitAt, closedAt,
             responseHrs, siteVisitHrs, resolutionHrs, resolution, warranty, clientDelay,
             remoteResolution, siteVisit, office:matchOffice(issue.site_name),
             room:issue.site_name||"—", callReference:issue.title };
  });

  const thisYearStart = new Date(now().getFullYear(), 0, 1);
  const allInsp = await pullFeed(`/feed/inspections?modified_after=${encodeURIComponent(CONFIG.reportStartDate)}`).catch(()=>[]);
  const sitesRaw = await pullFeed("/feed/sites").catch(()=>[]);
  const siteMap = {};
  sitesRaw.forEach(s=>{ siteMap[pick(s,["id","site_id"])] = pick(s,["name","site_name"])||"—"; });

  const hcvRows = allInsp
    .filter(i=>pick(i,["template_id","templateId"])===CONFIG.healthCheckTemplateId)
    .map(i=>({
      ref:(pick(i,["audit_id","inspection_id","id"])||"").toString().slice(-8),
      room:siteMap[pick(i,["site_id","site"])]||"—",
      status:pick(i,["date_completed","completed_at"])?"Completed":"In Progress",
      scheduled:pick(i,["created_at","date_started"]),
      completed:pick(i,["date_completed","completed_at"]),
    }));

  const officeHCVInsp = allInsp.filter(i=>
    pick(i,["template_id","templateId"])===CONFIG.officeHCVTemplateId &&
    new Date(pick(i,["created_at","date_started","date_completed"])||0) >= thisYearStart
  );
  const officeHCVRaw = await Promise.all(officeHCVInsp.map(async i => {
    const id = String(pick(i,["audit_id","inspection_id","id"])||"");
    const details = await scFetch(`/inspections/v1/inspections/${id}/details`).catch(()=>null);
    const siteLbl = siteMap[pick(i,["site_id","site"])]||"—";
    function getF(kw) {
      const items = details?.inspection?.items||[];
      function walk(arr) {
        for (const it of arr) {
          if ((it.label||"").toLowerCase().includes(kw)) {
            if (it.datetime_item?.datetime) return it.datetime_item.datetime;
            if (it.text_item?.text) return it.text_item.text;
            if (it.list_items?.responses?.length) return it.list_items.responses[0].value;
          }
          const f=walk(it.items||it.children||[]); if(f) return f;
        }
        return null;
      }
      return walk(items);
    }
    const scheduledRaw=getF("scheduled"), visitNumRaw=getF("visit"), outcome=getF("outcome")||getF("general state")||"—";
    const conductedOn=getF("conducted");
    const completed=conductedOn||pick(i,["date_completed","completed_at"]), isCompleted=!!completed;
    const sd=scheduledRaw?new Date(scheduledRaw):null;
    const status=isCompleted?"Completed":sd&&sd<now()?"Overdue":sd&&sd>=now()?"Booked":"In Progress";
    return { id, office:matchOffice(siteLbl), visitNum:visitNumRaw&&String(visitNumRaw).includes("2")?2:1,
             status, scheduled:scheduledRaw||null, completed:completed||null, outcome };
  }));

  const officeHCVSummary = CONFIG.offices.map(o => {
    const visits=officeHCVRaw.filter(h=>h.office===o);
    const v1=visits.find(h=>h.visitNum===1)||null, v2=visits.find(h=>h.visitNum===2)||null;
    const allowedVisits=CONFIG.hcvVisits[o]||2;
    const mkSlot=v=>v?{status:v.status,scheduled:v.scheduled,completed:v.completed,outcome:v.outcome}:{status:"Not scheduled",scheduled:null,completed:null,outcome:null};
    const visit2Slot=allowedVisits<2?{status:"N/A",scheduled:null,completed:null,outcome:null}:mkSlot(v2);
    return {office:o,visit1:mkSlot(v1),visit2:visit2Slot,allowedVisits};
  });

  const report = computeMetrics(cases, hcvRows, officeHCVSummary, reportingMonthKey);
  report.meta.mode = "live";
  report.improvements = improvements;
  report.meta.connection = {
    issuesPulled:allIssues.length, casesInPeriod:cases.length,
    actionsPulled:allActions.length, inspectionsPulled:allInsp.length,
    officeHCVPulled:officeHCVInsp.length,
  };
  return report;
}

function computeMetrics(cases, hcvRows, officeHCVSummary=[], reportingMonthKey=null) {
  // Month picker: everything is a snapshot as at the end of the selected month.
  const pickerMonths = last6Months();
  const thisMonthKey = pickerMonths[pickerMonths.length-1].key;
  const curKey = (reportingMonthKey && /^\d{4}-\d{2}$/.test(reportingMonthKey) && reportingMonthKey <= thisMonthKey) ? reportingMonthKey : thisMonthKey;
  const isPast = curKey !== thisMonthKey;
  const months = last6Months(curKey);
  const curMonth = months[months.length-1];
  const monthEnd = new Date(+curKey.slice(0,4), +curKey.slice(5,7), 1); // first moment of next month
  const asAt = isPast ? monthEnd : now();
  if (isPast) {
    cases = cases
      .filter(c => c.respondedAt && new Date(c.respondedAt) < monthEnd)
      .map(c => (c.closedAt && new Date(c.closedAt) >= monthEnd)
        ? { ...c, status:"Open", closedAt:null, resolutionHrs:null, resolution:null,
            remoteResolution:false, siteVisit:false,
            siteVisitAt: (c.siteVisitAt && new Date(c.siteVisitAt) < monthEnd) ? c.siteVisitAt : null,
            siteVisitHrs: (c.siteVisitAt && new Date(c.siteVisitAt) < monthEnd) ? c.siteVisitHrs : null }
        : c);
  }
  const t = CONFIG.targets;
  const closed    = cases.filter(c=>c.status==="Closed");
  const open      = cases.filter(c=>c.status==="Open");
  const slaClosed = closed.filter(c=>!c.warranty);
  const allClosed = closed;

  const trendLoggedClosed = months.map(m=>({
    month:m.label,
    logged:cases.filter(c=>mKey(c.respondedAt)===m.key).length,
    closed:closed.filter(c=>mKey(c.closedAt)===m.key).length,
  }));

  const slaByCategory = FAULTS.map(f=>{
    const cc = slaClosed.filter(c=>c.fault===f&&c.responseHrs!=null);
    const avg = cc.length ? cc.reduce((s,c)=>s+c.responseHrs,0)/cc.length : 0;
    return {fault:f, avg:+avg.toFixed(2), target:t[f], within:cc.length?avg<=t[f]:true, count:cc.length};
  });

  const siteVisitAvg = FAULTS.map(f=>{
    const all  = slaClosed.filter(c=>c.fault===f&&c.siteVisitHrs!=null);
    const excl = all.filter(c=>!c.clientDelay);
    const avgAll  = all.length  ? +(all.reduce((s,c)=>s+c.siteVisitHrs,0)/all.length).toFixed(2)  : null;
    const avgExcl = excl.length ? +(excl.reduce((s,c)=>s+c.siteVisitHrs,0)/excl.length).toFixed(2) : null;
    return {fault:f, avgAll, avgExcl, countAll:all.length, countExcl:excl.length};
  });

  // ── NEW: site visit trend by month ──
  const siteVisitTrend = months.map(m=>{
    const row={month:m.label};
    FAULTS.forEach(f=>{
      const cc=slaClosed.filter(c=>c.fault===f&&mKey(c.closedAt)===m.key&&c.siteVisitHrs!=null);
      row[f]=cc.length?+(cc.reduce((s,c)=>s+c.siteVisitHrs,0)/cc.length).toFixed(2):null;
    });
    return row;
  });

  const resolutionAvg = FAULTS.map(f=>{
    const cc = slaClosed.filter(c=>c.fault===f&&c.resolutionHrs!=null);
    const avg = cc.length ? +(cc.reduce((s,c)=>s+c.resolutionHrs,0)/cc.length).toFixed(2) : null;
    return {fault:f, avg, count:cc.length};
  });

  const slaTrend = months.map(m=>{
    const row={month:m.label};
    FAULTS.forEach(f=>{
      const cc=slaClosed.filter(c=>c.fault===f&&mKey(c.closedAt)===m.key&&c.responseHrs!=null);
      row[f]=cc.length?+(cc.reduce((s,c)=>s+c.responseHrs,0)/cc.length).toFixed(2):null;
    });
    return row;
  });

  const breachedCases = slaClosed
    .filter(c=>c.responseHrs!=null&&c.responseHrs>t[c.fault])
    .map(c=>({title:c.title,fault:c.fault,room:c.room,office:c.office,
               callReference:c.callReference,hrs:c.responseHrs,
               target:t[c.fault],over:+(c.responseHrs-t[c.fault]).toFixed(2),
               closed:c.closedAt,clientDelay:c.clientDelay}))
    .sort((a,b)=>b.over-a.over).slice(0,20);

  // Every room that has had a case (up to the selected month), for the "Cases by room" table
  const roomMap={};
  cases.forEach(c=>{
    const k=c.room||"—";
    const r=roomMap[k]||(roomMap[k]={office:c.office,room:k,total:0,sla:0,warranty:0,open:0,lastAt:null,lastRef:null});
    r.total++; if(c.warranty) r.warranty++; else r.sla++; if(c.status==="Open") r.open++;
    const at=c.occurredAt||c.respondedAt;
    if(at&&(!r.lastAt||new Date(at)>new Date(r.lastAt))){ r.lastAt=at; r.lastRef=(String(c.title||"").match(/F\d{5,}/)||[null])[0]; }
  });
  const roomTable=Object.values(roomMap).sort((a,b)=>b.total-a.total||new Date(b.lastAt)-new Date(a.lastAt));

  const roomCount={};
  allClosed.forEach(c=>{roomCount[c.room]=(roomCount[c.room]||0)+1;});
  const topRooms=Object.entries(roomCount).sort((a,b)=>b[1]-a[1]).slice(0,7).map(([name,value])=>({name,value}));
  const topRoomNames=topRooms.slice(0,5).map(r=>r.name);
  const roomTrend=months.map(m=>{
    const row={month:m.label};
    topRoomNames.forEach(r=>{
      row[r]      = slaClosed.filter(c=>c.room===r&&mKey(c.closedAt)===m.key).length;
      row[r+"_w"] = allClosed.filter(c=>c.warranty&&c.room===r&&mKey(c.closedAt)===m.key).length;
    });
    return row;
  });

  const resCount={};
  allClosed.forEach(c=>{const r=c.resolution||"Not recorded";resCount[r]=(resCount[r]||0)+1;});
  const byResolution=Object.entries(resCount).sort((a,b)=>b[1]-a[1]).map(([name,value])=>({name,value}));
  const topResNames=byResolution.slice(0,5).map(r=>r.name);
  const resTrend=months.map(m=>{
    const row={month:m.label};
    topResNames.forEach(r=>{
      row[r]      = slaClosed.filter(c=>(c.resolution||"Not recorded")===r&&mKey(c.closedAt)===m.key).length;
      row[r+"_w"] = allClosed.filter(c=>c.warranty&&(c.resolution||"Not recorded")===r&&mKey(c.closedAt)===m.key).length;
    });
    return row;
  });

  const allCasesServiceTrend = months.map(m=>({
    month:m.label,
    sla:     cases.filter(c=>!c.warranty&&mKey(c.respondedAt)===m.key).length,
    warranty:cases.filter(c=>c.warranty&&mKey(c.respondedAt)===m.key).length,
  }));

  const officeUsage={}, warrantyByOffice={}, remoteByOffice={};
  cases.forEach(c=>{
    if(c.remoteResolution) remoteByOffice[c.office]=(remoteByOffice[c.office]||0)+1;
    else if(c.warranty)    warrantyByOffice[c.office]=(warrantyByOffice[c.office]||0)+1;
    else if(c.siteVisit)   officeUsage[c.office]=(officeUsage[c.office]||0)+1;
  });
  const allOffices=new Set([...CONFIG.offices,...Object.keys(officeUsage)]);
  const officeAllocations=[...allOffices].map(o=>{
    const used=officeUsage[o]||0, alloc=CONFIG.callOutAllocation[o]||1;
    const pct=+(used/alloc*100).toFixed(1);
    return {office:o,alloc,used,remaining:alloc-used,pct,
            rag:pct>=90?"red":pct>=60?"amber":"green",
            warranty:warrantyByOffice[o]||0, remote:remoteByOffice[o]||0};
  }).sort((a,b)=>b.pct-a.pct);

  const curCases  = cases.filter(c=>mKey(c.respondedAt)===curKey);
  const curClosed = slaClosed.filter(c=>mKey(c.closedAt)===curKey);
  const openCases = open.map(c=>({
    title:c.title, fault:c.fault, room:c.room, office:c.office,
    callReference:c.callReference, created:c.respondedAt,
    ageHours:c.occurredAt?businessHoursBetween(c.occurredAt,asAt.toISOString()):null,
    warranty:c.warranty||false, clientDelay:c.clientDelay||false,
  }));

  const openByCategory={};
  FAULTS.forEach(f=>{openByCategory[f]=open.filter(c=>c.fault===f&&!c.warranty).length;});
  const roomDownBreaches=open.filter(c=>!c.warranty&&c.fault==="Room Down"&&
    c.responseHrs!=null&&c.responseHrs>t["Room Down"]).length;

  const expectedTotal=Object.values(CONFIG.hcvVisits).reduce((a,b)=>a+b,0);
  const allVisitSlots=officeHCVSummary.flatMap(o=>{
    const slots=[o.visit1];
    if(o.visit2?.status!=="N/A") slots.push(o.visit2);
    return slots;
  });

  return {
    meta:{mode:"sample",generatedAt:now().toISOString(),company:CONFIG.companyName,
          monthsLabels:months.map(m=>m.label),monthsKeys:months.map(m=>m.key),
          reportingMonth:curKey,reportingMonthLabel:curMonth.label,slaRef:"TECHPR-0510",
          isPast,asAt:asAt.toISOString(),pickerKeys:pickerMonths.map(m=>m.key),pickerLabels:pickerMonths.map(m=>m.label)},
    targets:t, responseTargets:CONFIG.responseTargets, callOutAllocationTotal:TOTAL_CALLOUT_ALLOC,
    kpis:{loggedThisMonth:curCases.length,closedThisMonth:curClosed.length,openNow:open.length,roomDownBreaches},
    warrantyThisMonth:curCases.filter(c=>c.warranty).length,
    warrantySixMonth:cases.filter(c=>c.warranty).length,
    warrantyThisMonthCases:curCases.filter(c=>c.warranty).map(c=>({title:c.title,fault:c.fault,room:c.room,created:c.respondedAt,status:c.status,warranty:true})),
    openByCategory, roomDownBreaches,
    trendLoggedClosed, slaByCategory, siteVisitAvg, siteVisitTrend, resolutionAvg, slaTrend, breachedCases,
    resolutionBreakdown:{
      siteVisit:        cases.filter(c=>c.siteVisit).length,
      siteVisitSLA:     cases.filter(c=>!c.warranty&&c.siteVisit).length,
      siteVisitWarranty:cases.filter(c=>c.warranty&&c.siteVisit).length,
      remote:           cases.filter(c=>c.remoteResolution).length,
      remoteSLA:        cases.filter(c=>!c.warranty&&c.remoteResolution).length,
      remoteWarranty:   cases.filter(c=>c.warranty&&c.remoteResolution).length,
      unrecorded:       cases.filter(c=>!c.siteVisit&&!c.remoteResolution&&c.status==="Closed").length,
    },
    topRooms, topRoomNames, roomTrend, roomTable, byResolution, topResNames, resTrend,
    serviceCalls:{month:curCases.length,sixMonth:cases.length,
      trend:months.map(m=>({month:m.label,visits:cases.filter(c=>mKey(c.respondedAt)===m.key).length})),
      allTrend:allCasesServiceTrend},
    hcv:{scheduled:hcvRows.length,completed:hcvRows.filter(h=>h.status==="Completed").length,
         inProgress:hcvRows.filter(h=>h.status==="In Progress").length,
         outstanding:hcvRows.filter(h=>h.status==="Scheduled").length,rows:hcvRows.slice(0,15)},
    officeHCV:{expected:expectedTotal,
               completed:allVisitSlots.filter(v=>v.status==="Completed").length,
               booked:allVisitSlots.filter(v=>v.status==="Booked").length,
               overdue:allVisitSlots.filter(v=>v.status==="Overdue").length,
               notScheduled:allVisitSlots.filter(v=>v.status==="Not scheduled").length,
               summary:officeHCVSummary},
    officeAllocations,
    loggedThisMonthCases:curCases.map(c=>({title:c.title,fault:c.fault,room:c.room,
      created:c.respondedAt,status:c.status,warranty:c.warranty||false,callReference:c.callReference})),
    closedThisMonthCases:curClosed.map(c=>({title:c.title,fault:c.fault,room:c.room,
      closed:c.closedAt,resolution:c.resolution,warranty:false,callReference:c.callReference,
      responseHrs:c.responseHrs,siteVisitHrs:c.siteVisitHrs,resolutionHrs:c.resolutionHrs,
      clientDelay:c.clientDelay})),
    openCases, improvements,
  };
}

function buildSampleReport(reportingMonthKey=null) {
  const months=last6Months();
  const roomDefs=[
    {room:"Leeds - Ryder",office:"Leeds"},{room:"Leeds - The Exchange",office:"Leeds"},
    {room:"Birmingham - Colmore",office:"Birmingham"},{room:"Manchester - Hardman",office:"Manchester"},
    {room:"Bristol - Glass Wharf",office:"Bristol"},{room:"Edinburgh - Atria",office:"Edinburgh"},
  ];
  const cases=[];
  months.forEach((m,mi)=>{
    const n=[4,6,5,4,7,2][mi]||5;
    for (let i=0;i<n;i++) {
      const fault=i%7===0?"Room Down":i%2?"Partial Fault":"Routine";
      const [y,mo]=m.key.split("-");
      const occurred=new Date(+y,+mo-1,2+(i*2)%25,8+(i%3));
      const responseDelay=0.2+(i%4)*0.3;
      const responded=new Date(occurred.getTime()+responseDelay*36e5);
      const siteDelay=responseDelay+(i%3)*2;
      const siteVisit=new Date(occurred.getTime()+siteDelay*36e5);
      const isOpen=mi===5&&i%5===0;
      const tgt=fault==="Room Down"?8:fault==="Partial Fault"?24:120;
      const resH=i%6===0?tgt*1.8:tgt*(0.2+(i%4)*0.15);
      const closedAt=isOpen?null:new Date(occurred.getTime()+resH*36e5);
      const rd=roomDefs[(mi*3+i)%roomDefs.length];
      cases.push({
        id:`s-${mi}-${i}`, title:`GT-${2570000+mi*100+i}`, fault,
        status:isOpen?"Open":"Closed",
        occurredAt:occurred.toISOString(), respondedAt:responded.toISOString(),
        siteVisitAt:isOpen?null:siteVisit.toISOString(),
        closedAt:closedAt?.toISOString()||null,
        responseHrs:+responseDelay.toFixed(2),
        siteVisitHrs:isOpen?null:+(businessHoursBetween(occurred.toISOString(),siteVisit.toISOString())||0).toFixed(2),
        resolutionHrs:isOpen?null:+(businessHoursBetween(occurred.toISOString(),closedAt?.toISOString()||null)||0).toFixed(2),
        resolution:isOpen?null:["Re-Configuration","Hardware Replacement","Re-Cabling","No Fault Found","Consumable"][i%5],
        siteVisit:!isOpen&&i%4!==0, remoteResolution:!isOpen&&i%4===0,
        warranty:false, clientDelay:i%8===0, office:rd.office, room:rd.room,
        callReference:`GT-${2570000+mi*100+i}`,
      });
    }
  });

  const hcvRows=[
    {ref:"HCV-001",room:"Event Rooms (Leeds)",status:"Completed",scheduled:"2025-09-15",completed:"2025-12-19"},
    {ref:"HCV-002",room:"Event Rooms (London)",status:"In Progress",scheduled:"2025-11-01",completed:null},
  ];
  const sampleStatuses=[
    ["Completed","Booked"],["Booked","N/A"],["Not scheduled","Not scheduled"],
    ["Completed","N/A"],["Overdue","N/A"],["Booked","N/A"],
    ["Not scheduled","Not scheduled"],["Completed","Booked"],["Overdue","Booked"],
    ["Not scheduled","Not scheduled"],["Booked","Not scheduled"],["Completed","Not scheduled"],
    ["Not scheduled","N/A"],["Booked","Not scheduled"],["Completed","Booked"],
    ["Overdue","N/A"],["Not scheduled","Not scheduled"],
  ];
  const mkDate=d=>new Date(now().getTime()+d*864e5).toISOString();
  const officeHCVSummary=CONFIG.offices.map((o,i)=>{
    const allowed=CONFIG.hcvVisits[o]||1;
    const [s1,s2raw]=sampleStatuses[i]||["Not scheduled","Not scheduled"];
    const s2=allowed<2?"N/A":s2raw;
    const mkV=s=>s==="N/A"?{status:"N/A",scheduled:null,completed:null,outcome:null}:
      ({status:s,outcome:s==="Completed"?(i%3===0?"Minor Issues":"All Good"):null,
      scheduled:s==="Not scheduled"?null:s==="Completed"?mkDate(-60):s==="Overdue"?mkDate(-5):mkDate(30),
      completed:s==="Completed"?mkDate(-45):null});
    return {office:o,visit1:mkV(s1),visit2:mkV(s2),allowedVisits:allowed};
  });

  const report=computeMetrics(cases,hcvRows,officeHCVSummary,reportingMonthKey);
  report.meta.mode="sample";
  report.meta.connection=null;
  report.improvements=improvements.length?improvements:[];
  return report;
}

app.use(express.json());
app.get("/api/report", async (req,res)=>{
  const m=req.query.month||null;
  try {
    if (!SC_TOKEN) return res.json(buildSampleReport(m));
    res.json(await buildLiveReport(m));
  } catch(err) { console.error(err); res.json({error:err.message,fallback:buildSampleReport(m)}); }
});
app.get("/api/improvements",        (req,res)=>res.json(improvements));
app.get("/api/improvements-storage",(req,res)=>res.json(storageStatus));
app.post("/api/improvements",       (req,res)=>{ const item={...req.body,id:"imp-"+Date.now()}; improvements.push(item); saveImprovements(improvements); res.json(item); });
app.put("/api/improvements/:id",    (req,res)=>{ const idx=improvements.findIndex(i=>i.id===req.params.id); if(idx===-1)return res.status(404).json({error:"Not found"}); improvements[idx]={...improvements[idx],...req.body}; saveImprovements(improvements); res.json(improvements[idx]); });
app.delete("/api/improvements/:id", (req,res)=>{ improvements=improvements.filter(i=>i.id!==req.params.id); saveImprovements(improvements); res.json({ok:true}); });
/* ── Admin API (Claude-operated case logging)
   Every route needs header x-admin-key matching the ADMIN_KEY env var.
   Disabled entirely if ADMIN_KEY is not set. The repo is public, so never
   add an unprotected write route. */
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const SC_STATUS = {
  actionToDo:"17e793a1-26a3-4ecd-99ca-f38ecc6eaa2e", actionInProgress:"20ce0cb1-387a-47d4-8c34-bc6fd3be0e27",
  actionComplete:"7223d809-553e-4714-a038-62dc98f3fbf3", issueOpen:"547ed646-5e34-4732-bb54-a199d304368a",
  issueResolved:"450484b1-56cd-4784-9b49-a3cf97d0c0ad",
};
function requireAdmin(req,res,next){
  if (!ADMIN_KEY) return res.status(503).json({ error:"Admin API disabled (ADMIN_KEY not set)" });
  const got = Buffer.from(String(req.get("x-admin-key")||"")); const want = Buffer.from(ADMIN_KEY);
  if (got.length!==want.length || !crypto.timingSafeEqual(got,want)) return res.status(401).json({ error:"Unauthorised" });
  next();
}
async function scCall(method, p, body){
  const r = await fetch(`${SC_BASE}${p}`, { method, headers:{ Authorization:`Bearer ${SC_TOKEN}`, Accept:"application/json", "Content-Type":"application/json" }, body: body?JSON.stringify(body):undefined });
  const t = await r.text(); let j=null; try{ j=JSON.parse(t); }catch{}
  return { ok:r.ok, status:r.status, json:j, message:(j&&j.message)||(r.ok?"":t.slice(0,200)) };
}
async function getLabelMap(){
  const r = await scCall("GET","/tasks/v1/customer_configuration/action_labels");
  const m = {}; ((r.json&&r.json.labels)||[]).forEach(l=>{ m[l.label_name]=l.label_id; });
  return m;
}
function rawLabels(labelStr){
  // returns [{id,name}] from the feed's pipe-separated label string
  if (!labelStr) return [];
  try { const arr = JSON.parse("[" + labelStr.split("}|{").join("},{").replace(/\|/g, ",") + "]");
        return arr.map(l=>({ id:l.label_id||l.labelId||l.id||null, name:l.label_name||l.labelName||"" })); }
  catch { return parseActionLabels(labelStr).map(n=>({ id:null, name:n })); }
}

// Look up a case by F-number: the issue(s), matched action(s) and the label list
app.get("/api/admin/case", requireAdmin, async (req,res)=>{
  const ref = String(req.query.ref||"").trim().toUpperCase();
  if (!/^F\d{5,}$/.test(ref)) return res.status(400).json({ error:"ref must look like F2687461" });
  const [issues, actions, labelMap] = await Promise.all([ pullFeed("/feed/issues").catch(()=>[]), pullFeed("/feed/actions").catch(()=>[]), getLabelMap() ]);
  const hits = issues.filter(i=>(i.title||"").toUpperCase().includes(ref));
  res.json({
    ref,
    issues: hits.map(i=>({ id:i.id, title:i.title, status:i.status, site:i.site_name, category_ok:i.category_id===CONFIG.issueCategoryId,
                           occurred_at:i.occurred_at, created_at:i.created_at, completed_at:i.completed_at||null,
                           actions: matchIssueToActions(i, actions).map(a=>({ id:a.id||a.action_id||a.task_id, title:a.title, status:a.status, labels:rawLabels(a.action_label), completed_at:a.completed_at||null })) })),
    availableLabels: Object.keys(labelMap),
  });
});

// Close a case: add labels to the action, mark action Complete, mark issue Resolved
app.post("/api/admin/close", requireAdmin, async (req,res)=>{
  const { issueId, actionId, addLabels=[], completedAt } = req.body||{};
  if (!issueId) return res.status(400).json({ error:"issueId required" });
  const when = completedAt && !isNaN(Date.parse(completedAt)) ? new Date(completedAt).toISOString() : new Date().toISOString();
  const steps = [];
  if (!actionId) {
    const i = await scCall("PUT",`/tasks/v1/incidents/${issueId}/status`,{ status_id:SC_STATUS.issueResolved, modified_at:when });
    return res.json({ ok:i.ok, steps:[{ step:"issue → Resolved", status:i.status, message:i.message }] });
  }
  const [actions, labelMap] = await Promise.all([ pullFeed("/feed/actions").catch(()=>[]), getLabelMap() ]);
  const act = actions.find(a=>(a.id||a.action_id||a.task_id)===actionId);
  if (!act) return res.status(404).json({ error:"Action not found in feed" });
  const missing = addLabels.filter(n=>!labelMap[n]);
  if (missing.length) return res.status(400).json({ error:"Unknown label(s): "+missing.join(", ") });
  const current = rawLabels(act.action_label).map(l=>l.id||labelMap[l.name]).filter(Boolean);
  const wanted = [...new Set([...current, ...addLabels.map(n=>labelMap[n])])];
  const now = when;
  const l = await scCall("PUT",`/tasks/v1/actions/${actionId}/label`,{ label_ids:wanted, modified_at:now }); steps.push({ step:"set action labels", status:l.status, message:l.message, labels:wanted.length });
  if (l.ok) { const a = await scCall("PUT",`/tasks/v1/actions/${actionId}/status`,{ status_id:SC_STATUS.actionComplete, modified_at:now }); steps.push({ step:"action → Complete", status:a.status, message:a.message }); }
  if (steps.every(s=>s.status<300)) { const i = await scCall("PUT",`/tasks/v1/incidents/${issueId}/status`,{ status_id:SC_STATUS.issueResolved, modified_at:now }); steps.push({ step:"issue → Resolved", status:i.status, message:i.message }); }
  res.json({ ok: steps.every(s=>s.status<300), steps });
});

// Correct an issue's client contact time (occurred_at)
app.post("/api/admin/occurred-at", requireAdmin, async (req,res)=>{
  const { issueId, occurredAt } = req.body||{};
  if (!issueId || !occurredAt || isNaN(Date.parse(occurredAt))) return res.status(400).json({ error:"issueId and a valid occurredAt required" });
  const r = await scCall("PUT",`/tasks/v1/incidents/${issueId}/occurred_at`,{ occurred_at:new Date(occurredAt).toISOString(), modified_at:new Date().toISOString() });
  res.status(r.ok?200:502).json({ ok:r.ok, status:r.status, message:r.message });
});

// ── Lookups: sites (rooms), labels, a user's SC id
let siteCache = { at:0, sites:[] };
async function getSites(){
  if (Date.now()-siteCache.at < 10*60*1000 && siteCache.sites.length) return siteCache.sites;
  const out=[]; let token="";
  for (let i=0;i<5;i++){
    const r = await scCall("POST","/directory/v1/folders/search",{ limit:1500, page_token:token||undefined, only_leaf_nodes:true });
    ((r.json&&r.json.folders)||[]).forEach(f=>{ if(f.folder&&!f.folder.deleted) {
      const anc = f.ancestors||[]; const parent = anc.length ? (anc[anc.length-1].id || (anc[anc.length-1].folder&&anc[anc.length-1].folder.id)) : null;
      out.push({ id:f.folder.id, name:f.folder.name, meta_label:f.folder.meta_label, parentId:parent||null });
    } });
    token = r.json&&r.json.next_page_token; if(!token) break;
  }
  siteCache = { at:Date.now(), sites:out };
  return out;
}
function findSite(sites, office, room){
  const norm = x => String(x||"").toLowerCase().replace(/[^a-z0-9]/g,"");
  const o = norm(office), rm = norm(room);
  const inOffice = sites.filter(s=>norm(s.name).startsWith(o));
  if (rm) { const hit = inOffice.find(s=>norm(s.name)===o+rm) || inOffice.find(s=>norm(s.name).includes(rm)); if (hit) return hit; }
  return inOffice.find(s=>norm(s.name)===o+"site") || inOffice.find(s=>norm(s.name)===o+"office") || null;
}
async function findUserId(email){
  const r = await scCall("POST","/users/search",{ email:[email] });
  const u = r.json&&r.json.users&&r.json.users[0];
  return { id:u?u.id:null, status:r.status, message:r.message };
}
app.get("/api/admin/lookups", requireAdmin, async (req,res)=>{
  const [sites, labels, user] = await Promise.all([ getSites(), getLabelMap(), req.query.email?findUserId(String(req.query.email)):Promise.resolve(null) ]);
  res.json({ sites, labels, user });
});

// ── Create a case: Issue + linked Action (fault label, assignee)
app.post("/api/admin/create", requireAdmin, async (req,res)=>{
  const { ref, summary, office, room, description="", occurredAt, fault, assigneeEmail } = req.body||{};
  if (!/^F\d{5,}$/.test(String(ref||""))) return res.status(400).json({ error:"ref must look like F2687461" });
  if (!summary || !office || !occurredAt || isNaN(Date.parse(occurredAt))) return res.status(400).json({ error:"summary, office and a valid occurredAt are required" });
  if (!FAULTS.includes(fault)) return res.status(400).json({ error:"fault must be one of "+FAULTS.join(", ") });
  const issues = await pullFeed("/feed/issues").catch(()=>[]);
  const dupe = issues.find(i=>(i.title||"").toUpperCase().includes(ref));
  if (dupe) return res.status(409).json({ error:`${ref} already exists in SafetyCulture`, issueId:dupe.id, title:dupe.title });
  const [sites, labelMap] = await Promise.all([ getSites(), getLabelMap() ]);
  const site = findSite(sites, office, room);
  const title = `${ref} - ${summary}`.slice(0,255);
  const steps = [];
  const inc = await scCall("POST","/tasks/v1/incidents/submit",{ title, category_id:CONFIG.issueCategoryId, occurred_at:new Date(occurredAt).toISOString(),
                 description:description.slice(0,500), site_id: site?site.id:undefined });
  const incidentId = inc.json&&inc.json.incident_id;
  steps.push({ step:"create issue", status:inc.status, message:inc.message, id:incidentId, unique_id:inc.json&&inc.json.unique_id });
  if (!incidentId) return res.status(502).json({ ok:false, steps });
  let collaborators;
  if (assigneeEmail) { const u = await findUserId(assigneeEmail); if (u.id) collaborators=[{ collaborator_id:u.id, collaborator_type:"USER", assigned_role:"ASSIGNEE" }]; else steps.push({ step:"find assignee", status:u.status, message:u.message||"user not found" }); }
  const act = await scCall("POST","/tasks/v1/actions",{ title, description, site_id: site?site.id:undefined, label_ids:[labelMap[fault]].filter(Boolean),
                 created_at: req.body.actionCreatedAt && !isNaN(Date.parse(req.body.actionCreatedAt)) ? new Date(req.body.actionCreatedAt).toISOString() : undefined,
                 references:[{ type:"INCIDENT", id:incidentId }], collaborators });
  const actionId = act.json&&act.json.action_id;
  steps.push({ step:"create linked action", status:act.status, message:act.message, id:actionId });
  res.json({ ok: !!(incidentId&&actionId), site: site?site.name:"(no site matched)", title, incidentId, actionId, steps });
});

// Add a linked Action to an existing Issue (e.g. one logged without an Action)
app.post("/api/admin/add-action", requireAdmin, async (req,res)=>{
  const { issueId, labels=[], createdAt, assigneeEmail, description="" } = req.body||{};
  if (!issueId) return res.status(400).json({ error:"issueId required" });
  const [issues, sites, labelMap] = await Promise.all([ pullFeed("/feed/issues").catch(()=>[]), getSites(), getLabelMap() ]);
  const issue = issues.find(i=>i.id===issueId);
  if (!issue) return res.status(404).json({ error:"Issue not found" });
  const missing = labels.filter(n=>!labelMap[n]); if (missing.length) return res.status(400).json({ error:"Unknown label(s): "+missing.join(", ") });
  const site = sites.find(x=>x.name===issue.site_name);
  let collaborators;
  if (assigneeEmail) { const u = await findUserId(assigneeEmail); if (u.id) collaborators=[{ collaborator_id:u.id, collaborator_type:"USER", assigned_role:"ASSIGNEE" }]; }
  const act = await scCall("POST","/tasks/v1/actions",{ title:issue.title, description, site_id:site?site.id:undefined,
     label_ids:labels.map(n=>labelMap[n]), references:[{ type:"INCIDENT", id:issueId }], collaborators, suppress_create_notifications:true,
     created_at: createdAt && !isNaN(Date.parse(createdAt)) ? new Date(createdAt).toISOString() : undefined });
  res.status(act.ok?200:502).json({ ok:act.ok, status:act.status, message:act.message, actionId:act.json&&act.json.action_id, title:issue.title, site:site?site.name:null });
});

// ── Sites (rooms): add, rename, remove
const normName = x => String(x||"").toLowerCase().replace(/[^a-z0-9]/g,"");
async function siteCaseCount(siteName){
  const issues = await pullFeed("/feed/issues").catch(()=>[]);
  return issues.filter(i=>i.site_name===siteName).length;
}
app.post("/api/admin/site/add", requireAdmin, async (req,res)=>{
  const { office, room } = req.body||{};
  if (!CONFIG.offices.includes(office) || !room) return res.status(400).json({ error:"office must be one of the 17 offices; room required" });
  const name = `${office} - ${String(room).trim()}`;
  const sites = await getSites();
  const clash = sites.find(x=>normName(x.name)===normName(name));
  if (clash) return res.status(409).json({ error:"Site already exists", site:clash });
  const siblings = sites.filter(x=>normName(x.name).startsWith(normName(office)));
  const parentCounts = {}; siblings.forEach(x=>{ if(x.parentId) parentCounts[x.parentId]=(parentCounts[x.parentId]||0)+1; });
  const parentId = Object.entries(parentCounts).sort((a,b)=>b[1]-a[1])[0]?.[0];
  const meta_label = siblings[0]?.meta_label || "location";
  const r = await scCall("POST","/directory/v1/folder",{ name, meta_label, parent_id:parentId||undefined });
  siteCache.at = 0;
  res.status(r.ok?200:502).json({ ok:r.ok, status:r.status, message:r.message, site:r.json&&r.json.folder?{ id:r.json.folder.id, name:r.json.folder.name }:null, parentId:parentId||null, meta_label });
});
app.post("/api/admin/site/rename", requireAdmin, async (req,res)=>{
  const { siteId, newName } = req.body||{};
  if (!siteId || !newName) return res.status(400).json({ error:"siteId and newName required" });
  const sites = await getSites();
  const site = sites.find(x=>x.id===siteId); if (!site) return res.status(404).json({ error:"Site not found" });
  let r = await scCall("PATCH",`/directory/v1/folder/${siteId}`,{ name:{ val:newName } });
  if (!r.ok) r = await scCall("PATCH",`/directory/v1/folder/${siteId}`,{ name:newName });
  siteCache.at = 0;
  res.status(r.ok?200:502).json({ ok:r.ok, status:r.status, message:r.message, from:site.name, to:newName });
});
// Removal is irreversible in SC: refuses if the site has any cases unless force:true
app.post("/api/admin/site/remove", requireAdmin, async (req,res)=>{
  const { siteId, force=false } = req.body||{};
  const sites = await getSites();
  const site = sites.find(x=>x.id===siteId); if (!site) return res.status(404).json({ error:"Site not found" });
  const cases = await siteCaseCount(site.name);
  if (cases && !force) return res.status(409).json({ error:`${site.name} has ${cases} case(s); rename it instead, or pass force:true`, cases });
  const r = await scCall("DELETE",`/directory/v1/folders?folder_ids=${encodeURIComponent(siteId)}`);
  siteCache.at = 0;
  res.status(r.ok?200:502).json({ ok:r.ok, status:r.status, message:r.message, removed:site.name, cases });
});

// Move an issue to a different site (room)
app.post("/api/admin/issue-site", requireAdmin, async (req,res)=>{
  const { issueId, siteName } = req.body||{};
  if (!issueId || !siteName) return res.status(400).json({ error:"issueId and siteName required" });
  const site = (await getSites()).find(x=>x.name===siteName);
  if (!site) return res.status(404).json({ error:"No site called "+siteName });
  const r = await scCall("PUT",`/tasks/v1/incidents/${issueId}/site`,{ site_id:{ value:site.id } });
  res.status(r.ok?200:502).json({ ok:r.ok, status:r.status, message:r.message, site:site.name });
});

app.use(express.static(path.join(__dirname,"public")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
loadImprovements().then(list=>{
  improvements = Array.isArray(list) ? list : [];
  app.listen(PORT,()=>console.log(`AV Dashboard on port ${PORT} — ${SC_TOKEN?"LIVE":"SAMPLE DATA"} — improvements: ${storageStatus.mode} (${improvements.length})`));
});
