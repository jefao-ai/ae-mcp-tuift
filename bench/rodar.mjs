// Régua de tokens: roda pedidos padrão no Claude Code (claude -p) contra um After
// Effects sem janela (scripts/ae-sem-janela.ps1) e grava tokens, custo e tempo.
// Cada rodada reabre o projeto de teste do zero.
// Uso: node bench/rodar.mjs [--modos nosso,livre] [--tarefas T1,T2] [--vezes 1] [--modelo sonnet]
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdirSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SAIDA = "C:/ae/bench";
const FIXTURE = "C:/ae/bench/fixture.aep";
const TRABALHO = "C:/ae/bench/trabalho.aep";
const INST = process.env.AE_MCP_INSTANCE || "ae-headless";
const arg = (k, d) => {
  const i = process.argv.indexOf("--" + k);
  return i > 0 ? process.argv[i + 1] : d;
};

export const TAREFAS = {
  T0: "Responda apenas: ok.",
  T1: "Na comp Main, renomeie as camadas com nome genérico (Layer 12, Shape Layer 3) pelo que elas são, e coloque uma cor de rótulo diferente para cards, textos e fundo.",
  T2: "Na comp Main, faça os 6 cards entrarem um depois do outro com uma mola, começando em 0,5 s.",
  T3: "A camada Preco da comp Main está com erro de expressão. Conserte mantendo a ideia de tremer a opacidade.",
  T4: "Na comp Main, faça o Titulo entrar em 0 s com escala e opacidade e sair em 9 s.",
  T5: "Na comp Main, deixe o Fundo com câmera viva (movimento sutil e contínuo) e confira olhando os quadros antes de dizer que terminou.",
};

const MODOS = {
  // O nosso jeito: todas as ferramentas da ponte, eval desligado (movimentos prontos).
  nosso: { env: { AE_MCP_TOOLS: "all" }, extra: [] },
  // Modo do painel: 4 ferramentas, cola de operações nas instruções, eval como reserva.
  painel: { env: { AE_MCP_TOOLS: "painel", AE_MCP_ENABLE_EVAL: "1" }, extra: [] },
  // O jeito Atom / AE GPT: só script livre.
  livre: {
    env: { AE_MCP_TOOLS: "core", AE_MCP_ENABLE_EVAL: "1" },
    extra: [
      "--append-system-prompt",
      "Para mexer no After Effects use somente ae_do com operation eval.run, escrevendo ExtendScript. Para ver o resultado use ae_render_frame. Não use outras operações nem ferramentas.",
    ],
    bloquear:
      "ae_project_info ae_comp_info ae_layer_info ae_catalog ae_save_project ae_project_export_json ae_project_import_json ae_see ae_review_motion ae_expressions_check ae_sound_cues ae_render_video ae_render_status ae_plano_check ae_checkpoint ae_lessons ae_preparar_movimento_web ae_get_skill ae_get_skill_asset ae_version_info ae_docs"
        .split(" ")
        .map((n) => "mcp__after-effects__" + n),
  },
};

// Neste PC o After cai a cada ~2,5 min em qualquer modo: um AE novo por rodada.
const HB = path.join(os.tmpdir(), "mcp-aftereffects/runtime/instances", INST, "heartbeat.json");
const hb = () => {
  try {
    return JSON.parse(readFileSync(HB, "utf8"));
  } catch {
    return null;
  }
};
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
export const aeVivo = () => {
  const h = hb();
  return !!h && Date.now() - h.ts < 4000;
};
async function aeNovo() {
  if (aeVivo()) {
    writeFileSync(path.join(path.dirname(HB), "STOP"), "");
    for (let i = 0; i < 40 && aeVivo(); i++) await espera(500);
  }
  const antes = Date.now();
  spawn(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(ROOT, "scripts/ae-sem-janela.ps1"),
      "-id",
      INST,
      "-maxS",
      "170",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  for (let i = 0; i < 120; i++) {
    const h = hb();
    if (h && h.startedAt > antes && h.ticks > 2 && aeVivo()) return;
    await espera(500);
  }
  throw new Error("o After sem janela não subiu");
}

function evalAE(code, timeout = 120000) {
  return spawnSync(
    process.execPath,
    [
      path.join(ROOT, "scripts/tuift-call.mjs"),
      "ae_do",
      JSON.stringify({ operation: "eval.run", args: { code } }),
    ],
    {
      env: { ...process.env, AE_MCP_INSTANCE: INST, AE_MCP_ENABLE_EVAL: "1" },
      encoding: "utf8",
      timeout,
    },
  );
}
const evalAEAsync = (code) =>
  new Promise((res) => {
    const c = spawn(
      process.execPath,
      [
        path.join(ROOT, "scripts/tuift-call.mjs"),
        "ae_do",
        JSON.stringify({ operation: "eval.run", args: { code } }),
      ],
      {
        env: { ...process.env, AE_MCP_INSTANCE: INST, AE_MCP_ENABLE_EVAL: "1" },
        stdio: "ignore",
        windowsHide: true,
      },
    );
    const t = setTimeout(() => c.kill(), 30000);
    c.on("exit", () => {
      clearTimeout(t);
      res();
    });
  });

// Guarda: salva o trabalho a cada 8 s; se o AE cair, abre outro com o último salvo.
function guarda() {
  let ativo = true,
    revividas = 0;
  (async () => {
    while (ativo) {
      await espera(8000);
      if (!ativo) break;
      if (aeVivo()) {
        await evalAEAsync(`app.project.save(new File("${TRABALHO}")); return 1;`);
        continue;
      }
      try {
        await aeNovo();
        evalAE(`app.open(new File("${TRABALHO}")); return 1;`);
        revividas++;
      } catch {}
    }
  })();
  return () => {
    ativo = false;
    return revividas;
  };
}

function reabrir() {
  const r = evalAE(
    `app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES); app.open(new File("${FIXTURE}")); app.project.save(new File("${TRABALHO}")); return app.project.numItems;`,
  );
  if (!/"ok": true/.test(r.stdout))
    throw new Error("não reabriu o projeto: " + r.stdout + r.stderr);
}

function conferir() {
  const code =
    `var c=AE.findCompByNameOrId("Main"),o=[];for(var i=1;i<=c.numLayers;i++){var l=c.layer(i),k=0,ex="";` +
    `function w(g){for(var j=1;j<=g.numProperties;j++){var p=g.property(j);if(p.numProperties!==undefined&&p.propertyType!==PropertyType.PROPERTY){w(p)}else{try{k+=p.numKeys;if(p.expressionEnabled)ex+=p.name+(p.expressionError?"(ERRO)":"")+";"}catch(e){}}}}` +
    `w(l);o.push(l.name+"|rot"+l.label+"|k"+k+(ex?"|ex:"+ex:""))}return o.join("  ");`;
  const r = spawnSync(
    process.execPath,
    [
      path.join(ROOT, "scripts/tuift-call.mjs"),
      "ae_do",
      JSON.stringify({ operation: "eval.run", args: { code } }),
    ],
    {
      env: { ...process.env, AE_MCP_INSTANCE: INST, AE_MCP_ENABLE_EVAL: "1" },
      encoding: "utf8",
      timeout: 120000,
    },
  );
  const m = r.stdout.match(/"result": "([^"]*)"/);
  return m ? m[1] : r.stdout.slice(0, 300);
}

const rodarProc = (cmd, args, opts) =>
  new Promise((res) => {
    const c = spawn(cmd, args, { ...opts, windowsHide: true });
    let out = "",
      err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => c.kill(), 15 * 60000);
    c.on("exit", () => {
      clearTimeout(t);
      res({ stdout: out, stderr: err });
    });
    c.stdin.end();
  });

async function rodarGrok(modo, tarefa) {
  const extra = modo === "livre" ? ["--rules", MODOS.livre.extra[1]] : [];
  const t = Date.now();
  const r = await rodarProc(
    "grok",
    [
      "-p",
      TAREFAS[tarefa],
      "--output-format",
      "json",
      "--no-memory",
      "--permission-mode",
      "bypassPermissions",
      ...extra,
    ],
    {
      cwd: path.join(SAIDA, "grok-" + modo),
      env: {
        ...process.env,
        GROK_HOME: "C:/ae/bench/grok-home",
        GROK_AUTH_PATH: path.join(os.homedir(), ".grok", "auth.json"),
      },
    },
  );
  const s = Math.round((Date.now() - t) / 1000);
  let j = {};
  const out = r.stdout || "";
  try {
    j = JSON.parse(out.slice(out.indexOf("{")));
  } catch {
    j = { text: out + (r.stderr || ""), erro: true };
  }
  const u = j.usage || {};
  return {
    agente: "grok",
    modo,
    tarefa,
    s,
    turnos: j.num_turns,
    custo: j.total_cost_usd,
    entrada: u.input_tokens,
    cache_lido: u.cache_read_input_tokens,
    cache_gravado: u.cache_creation_input_tokens,
    saida: u.output_tokens,
    raciocinio: u.reasoning_tokens,
    erro: !!j.erro || j.stopReason === "cancelled",
    resposta: String(j.text || "").slice(0, 400),
    modelos: Object.keys(j.modelUsage || {}).join(","),
  };
}

async function rodar(modo, tarefa, modelo) {
  const cfg = path.join(SAIDA, `mcp-${modo}.json`);
  const M = MODOS[modo];
  writeFileSync(
    cfg,
    JSON.stringify({
      mcpServers: {
        "after-effects": {
          command: process.execPath,
          args: [path.join(ROOT, "dist/index.js")],
          env: { AE_MCP_INSTANCE: INST, AE_MCP_AUTOSTART: "0", ...M.env },
        },
      },
    }),
  );
  const args = [
    "-p",
    TAREFAS[tarefa],
    "--output-format",
    "json",
    "--mcp-config",
    cfg,
    "--strict-mcp-config",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--dangerously-skip-permissions",
    "--max-turns",
    "40",
    ...M.extra,
  ];
  if (M.bloquear) args.push("--disallowedTools", ...M.bloquear);
  if (modelo) args.push("--model", modelo);
  const t = Date.now();
  const r = await rodarProc("claude", args, { cwd: SAIDA });
  const s = Math.round((Date.now() - t) / 1000);
  let j = {};
  try {
    j = JSON.parse(r.stdout);
  } catch {
    j = { result: (r.stdout || "") + (r.stderr || ""), is_error: true };
  }
  const u = j.usage || {};
  return {
    agente: "claude",
    modo,
    tarefa,
    s,
    turnos: j.num_turns,
    custo: j.total_cost_usd,
    entrada: u.input_tokens,
    cache_lido: u.cache_read_input_tokens,
    cache_gravado: u.cache_creation_input_tokens,
    saida: u.output_tokens,
    erro: !!j.is_error,
    resposta: String(j.result || "").slice(0, 400),
    modelos: Object.keys(j.modelUsage || {}).join(","),
  };
}

if (import.meta.url === "file:///" + process.argv[1].replace(/\\/g, "/")) {
  const modos = arg("modos", "nosso,livre").split(",");
  const tarefas = arg("tarefas", "T0,T1,T2,T3,T4,T5").split(",");
  const vezes = +arg("vezes", "1");
  const modelo = arg("modelo", "");
  mkdirSync(SAIDA, { recursive: true });
  const arq = path.join(SAIDA, "resultados.jsonl");
  const agentes = arg("agentes", "claude").split(",");
  // Na saída (inclusive por erro): parar o AE e devolver as vagas da fila que ficaram no nosso nome.
  process.on("exit", () => {
    try {
      if (aeVivo()) writeFileSync(path.join(path.dirname(HB), "STOP"), "");
    } catch {}
    for (const v of [1, 2]) {
      const f = `C:/ae/vaga-${v}.lock`;
      try {
        if (existsSync(f) && readFileSync(f, "utf8").startsWith("headless-" + INST))
          spawnSync(process.execPath, ["C:/ae/fila.mjs", "soltar", String(v)]);
      } catch {}
    }
  });
  for (let v = 0; v < vezes; v++)
    for (const tarefa of tarefas)
      for (const agente of agentes)
        for (const modo of modos) {
          if (tarefa === "T0" && modo !== modos[0]) continue;
          let res;
          for (let tent = 1; tent <= 3; tent++) {
            await aeNovo();
            reabrir();
            const parar = guarda();
            res =
              agente === "grok" ? await rodarGrok(modo, tarefa) : await rodar(modo, tarefa, modelo);
            res.revividas = parar();
            if (!aeVivo()) {
              await aeNovo();
              evalAE(`app.open(new File("${TRABALHO}")); return 1;`);
            }
            res.ae_caiu = false;
            res.estado = res.ae_caiu || tarefa === "T0" ? "" : conferir();
            res.tentativa = tent;
            res.quando = new Date().toISOString();
            appendFileSync(arq, JSON.stringify(res) + "\n");
            console.log(
              `${tarefa} ${agente}/${modo}: ${res.s}s, ${res.turnos} turnos, US$ ${res.custo?.toFixed?.(3)}, saída ${res.saida}, cache lido ${res.cache_lido}${res.erro ? " ERRO" : ""}${res.revividas ? ` (AE caiu ${res.revividas}x e voltou)` : ""}`,
            );
            if (!res.ae_caiu) break;
          }
        }
  if (aeVivo()) writeFileSync(path.join(path.dirname(HB), "STOP"), "");
}
