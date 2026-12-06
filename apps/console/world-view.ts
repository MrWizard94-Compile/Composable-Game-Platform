import { scenePreview, type SceneHistory } from "../../src/modules/scene.ts";
import { frameError } from "../../src/modules/frame.ts";

function esc(value: string): string {
  const amp = String.fromCharCode(38);
  return value.replace(/[&<>"']/g, (char) => {
    if (char === amp) return amp + "amp;";
    if (char === "<") return amp + "lt;";
    if (char === ">") return amp + "gt;";
    if (char === "\"") return amp + "quot;";
    return amp + "#39;";
  });
}

/** Editor markup. Every button name here is wired by the console click handler. */
export function renderWorld(
  history: SceneHistory,
  note: string,
  providers: { profileId: string; name: string; version: string }[],
  providerId: string,
  components: { type: string; label: string; fields: { key: string; label: string; kind: string }[] }[],
): string {
  const scene = history.current;
  const selected = scene.entities.find((item) => item.id === history.selected);
  const rows = scene.entities.map((entity) => {
    const current = entity.id === history.selected ? " aria-current=\"true\"" : "";
    return '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-select" data-id="' + esc(entity.id) + '"' + current + ">" + esc(entity.name) + "</button>";
  }).join("");
  const parentOptions = '<option value="">None</option>' + scene.entities
    .filter((item) => item.id !== selected?.id)
    .map((item) => '<option value="' + esc(item.id) + '"' + (selected?.parent === item.id ? " selected" : "") + ">" + esc(item.name) + "</option>")
    .join("");
  const fields = selected
    ? '<label class="search-control">X<input class="cgp-control" data-control="scene-x" type="number" value="' + selected.transform.x + '"></label>'
      + '<label class="search-control">Y<input class="cgp-control" data-control="scene-y" type="number" value="' + selected.transform.y + '"></label>'
      + '<label class="search-control">Rotation<input class="cgp-control" data-control="scene-rotation" type="number" step="0.1" value="' + selected.transform.rotation + '"></label>'
      + '<label class="search-control">Scale X<input class="cgp-control" data-control="scene-scale-x" type="number" step="0.1" value="' + selected.transform.scaleX + '"></label>'
      + '<label class="search-control">Scale Y<input class="cgp-control" data-control="scene-scale-y" type="number" step="0.1" value="' + selected.transform.scaleY + '"></label>'
      + '<label class="search-control">Parent<select class="cgp-control" data-control="scene-parent">' + parentOptions + "</select></label>"
    : '<p class="notice-empty">Select an object to edit its transform.</p>';
  const assets = scene.assets.length
    ? scene.assets.map((asset) => '<li><span class="table-primary">' + esc(asset.name) + '</span> <span class="table-secondary">' + esc(asset.mime) + "</span> "
      + (selected ? '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-use-asset" data-id="' + esc(asset.id) + '">Use on selection</button>' : "")
      + "</li>").join("")
    : "<li>No imported assets.</li>";
  const preview = scenePreview(scene);
  const problem = frameError(preview);
  const providerOptions = providers.length
    ? providers.map((item) => '<option value="' + esc(item.profileId) + '"' + (item.profileId === providerId ? " selected" : "") + ">" + esc(item.name) + " " + esc(item.version) + "</option>").join("")
    : '<option value="">No cgp.scene provider</option>';
  const addComponents = selected
    ? components.filter((item) => !selected.components.some((component) => component.type === "field" && component.name === item.type)).map((item) => '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-component" data-type="' + esc(item.type) + '">Add ' + esc(item.label) + "</button>").join("")
    : "";
  const componentFields = selected
    ? components.flatMap((item) => {
      const component = selected.components.find((row) => row.type === "field" && row.name === item.type);
      if (!component || component.type !== "field") return [];
      return item.fields.map((field) => {
        const current = component.values[field.key];
        const shown = current === undefined ? "" : String(current);
        const input = field.kind === "number"
          ? '<input class="cgp-control" data-control="component-field" data-component="' + esc(item.type) + '" data-key="' + esc(field.key) + '" type="number" value="' + esc(shown) + '">'
          : '<input class="cgp-control" data-control="component-field" data-component="' + esc(item.type) + '" data-key="' + esc(field.key) + '" value="' + esc(shown) + '">';
        return '<label class="search-control">' + esc(field.label) + input + "</label>";
      });
    }).join("")
    : "";
  return '<div class="world-layout"><div class="world-stage"><canvas id="scene-board" class="lantern-board" width="420" height="240" aria-label="Scene preview"></canvas>'
    + '<div class="lantern-actions">'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="camera-left">Pan left</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="camera-right">Pan right</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="camera-up">Pan up</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="camera-down">Pan down</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="zoom-in">Zoom in</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="zoom-out">Zoom out</button>'
    + "</div></div><div class=\"world-side\">"
    + '<div class="lantern-actions">'
    + '<label class="search-control">Scene provider<select class="cgp-control" data-control="scene-provider">' + providerOptions + "</select></label>"
    + '<button class="cgp-button cgp-button--primary" type="button" data-action="scene-add">Add object</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-duplicate">Duplicate</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-delete">Delete</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-undo">Undo</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-redo">Redo</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-grid">Grid ' + scene.grid + "</button>"
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-body">Attach body</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-unbody">Remove body</button>'
    + addComponents
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-new">New scene</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-save">Save scene</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-lock">Lock composition</button>'
    + '<button class="cgp-button cgp-button--secondary" type="button" data-action="scene-export">Export game</button>'
    + '<button class="cgp-button cgp-button--primary" type="button" data-action="scene-play">Play scene</button>'
    + "</div>"
    + '<p id="scene-note">' + esc(note || problem || scene.name) + "</p>"
    + '<div class="world-hierarchy" aria-label="Scene hierarchy">' + (rows || '<p class="notice-empty">The scene is empty.</p>') + "</div>"
    + '<div class="world-fields">' + fields + componentFields + "</div>"
    + '<label class="search-control">Import asset<input class="cgp-control" data-control="scene-import" type="file" accept="image/png,image/jpeg,audio/wav,application/json"></label>'
    + "<ul>" + assets + "</ul>"
    + '<p class="table-secondary">Zoom ' + scene.camera.zoom + " · camera " + scene.camera.x + "," + scene.camera.y + "</p>"
    + "</div></div>";
}
