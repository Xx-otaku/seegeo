const key = "seegeo-export-task-ids";

export function exportSelection() {
  return JSON.parse(sessionStorage.getItem(key) ?? "[]");
}

export function saveExportSelection(ids) {
  sessionStorage.setItem(key,JSON.stringify([...new Set(ids)]));
}
