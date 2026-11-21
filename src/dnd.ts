// Shared drag-and-drop state: dataTransfer contents are not readable during dragover.
export const DND_TYPE = "application/x-filetree-paths";

export const dnd = {
  paths: [] as string[],
  /** Folder that contains the dragged items (dropping back onto it is a no-op). */
  from: "" as string,
};

export function startDrag(e: DragEvent, paths: string[], from: string) {
  dnd.paths = paths;
  dnd.from = from;
  if (!e.dataTransfer) return;
  e.dataTransfer.effectAllowed = "copyMove";
  e.dataTransfer.setData(DND_TYPE, JSON.stringify(paths));
  e.dataTransfer.setData("text/plain", paths.join("\n"));
}

export const isFileDrag = (e: DragEvent) => !!e.dataTransfer?.types.includes(DND_TYPE);

export function endDrag() {
  dnd.paths = [];
  dnd.from = "";
  document.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
}
