// Server instructions sent to the MCP client. They only mention tools that are
// actually registered (profile, optional docs folder, read-only mode).

import { listOps } from "./registry.js";

// Operations most requests need, listed with their params in the painel
// instructions so the model does not spend a turn (and ~26k characters) on
// ae_catalog to learn a signature.
const COLA = [
  "comp.info",
  "layer.info",
  "comp.sample",
  "layer.set_props",
  "layer.create_text",
  "layer.create_shape",
  "layer.create_solid",
  "layer.duplicate",
  "layer.delete",
  "layer.set_parent",
  "property.set",
  "keyframe.apply",
  "keyframe.set_easing",
  "expression.set",
  "expression.remove",
  "text.set_content",
  "effect.add",
  "effect.set_property",
  "marker.add_comp",
  "tuift.mola",
  "tuift.entrada",
  "tuift.saida",
  "tuift.stagger",
  "tuift.vivo",
  "tuift.camera_viva",
  "tuift.curva",
  "tuift.morph",
  "tuift.cena",
  "eval.run",
];

function colaDeOperacoes(): string {
  const byName = new Map(listOps().map((o) => [o.name, o]));
  return COLA.filter((n) => byName.has(n))
    .map((n) => {
      const o = byName.get(n)!;
      return `${n}(${o.params.map((p) => `${p.name}${p.required ? "" : "?"}`).join(",")})`;
    })
    .join("; ");
}

/** Instructions of the `painel` profile: the fast path for a chat request. */
export function buildPainelInstructions(tools: ReadonlySet<string>): string {
  return [
    "After Effects bridge, chat panel mode. Aim for 1 to 3 calls per request.",
    "1) Unknown comp? ae_do comp.info {comp} once (layer list). Every ae_do response already carries the active comp and selection: never re-read what it showed.",
    "2) Make the WHOLE change in ONE ae_do batch.run {ops:[{operation,args},...]} and end the batch with a read-back child (comp.sample or layer.info with detail:'summary' on the layers you touched). Do not split a request into many calls.",
    "Operations (params, ? = optional): " + colaDeOperacoes() + ".",
    "layer accepts index | name | {id} | 'selected' | 'all' | an array. property is a path array, e.g. ['Transform','Opacity']. Times in seconds, colors RGB 0-1.",
    "Motion: prefer the house moves tuift.* (mola = spring entrance, entrada/saida = in/out, stagger = cascade, camera_viva/vivo = never-still holds). Use eval.run (ES3 ExtendScript, return a value) only when no operation fits.",
    "ae_catalog only for an operation not listed above.",
    tools.has("ae_see")
      ? "3) ae_see only when the user asks to look/check, or the result is visual motion you cannot verify from the read-back numbers: one call, count <= 6, thumbWidth 360."
      : "",
    "Each ae_do call is one undo step." +
      (tools.has("ae_checkpoint")
        ? " ae_checkpoint create before deleting layers or restructuring comps."
        : ""),
    "DIALOG_OPEN -> ae_do instance.dismiss_dialog. After a TIMEOUT, read state before retrying.",
    "Answer the user in Portuguese, 1 to 3 short sentences: what changed.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function buildInstructions(tools: ReadonlySet<string>): string {
  const has = (n: string) => tools.has(n);
  const parts: string[] = [
    "After Effects bridge ae-mcp-tuift (MCP for After Effects + TUIFT Media studio tools).",
    "Flow: ae_plano_check on the scene plan → ae_context → " +
      (has("ae_get_skill") ? "ae_get_skill(ae-clean-rig) → " : "") +
      "build (ae_catalog/ae_do; batch.run for related operations; tuift.cena names the scenes) →",
    "LOOK with ae_see (contact sheet image; check mid-movement frames; cenas: true shows each scene) → ae_review_motion (humano ou robotizado? also checks identidade.json when the project has one) →",
    "ae_expressions_check after writing expressions → ae_sound_cues" +
      (has("ae_place_sfx") ? "/ae_place_sfx" : "") +
      " → ae_render_video (background) + ae_render_status" +
      (has("ae_avaliar_render")
        ? " → ae_avaliar_render on the final file (measured score + review packet for an external video reviewer)."
        : "."),
    "Moving a project to another machine: project.collect, or footage.relink to swap path prefixes in bulk.",
    "For Figma source, use figma.capture_frame, run its read-only script with the authenticated Figma connector, then pass the captured tree to figma.import_frame. Review warnings and render a frame to verify the import.",
    "Ready-made animations by name: tuift.morph {de, para, mola} turns one layer (shape, PNG, text) into another with a",
    'spring ("make the AE icon turn into the Spotify one"); import images with project.import_file + layer.create_footage first.',
    "House moves are ae_do operations in category tuift: tuift.mola (entrance of card/button/bubble/badge, UI morph),",
    "tuift.entrada/tuift.saida, tuift.stagger, tuift.vivo (holds never dead), tuift.camera_viva, tuift.curva (saas/board).",
    "Safety: ae_checkpoint create before structural changes; a batch is not transactional; after a TIMEOUT read state",
    "before retrying; DIALOG_OPEN → ae_do instance.dismiss_dialog. Scripts are ES3 (eval.run)" +
      (has("ae_docs") ? " — check ae_docs when unsure." : "."),
    "Failed calls carry matching lessons from the journal; add new ones with ae_lessons.",
    "Never claim done from a tool result alone: a rendered frame you looked at is the proof.",
  ];
  return parts.join(" ");
}
