/** Lets the router ask the Settings form whether it has unsaved changes. */
let isDirty: () => boolean = () => false;
export function registerDirty(fn: () => boolean): void { isDirty = fn; }
export function clearDirty(): void { isDirty = () => false; }
export function confirmLeave(): boolean {
  return !isDirty() || window.confirm('You have unsaved changes in Settings. Leave without saving?');
}
