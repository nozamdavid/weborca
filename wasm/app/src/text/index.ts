/**
 * @file index.ts
 * 3D Text & Emboss tool for OrcaSlicer Web.
 *
 * MOUNTING & HISTORY INTEGRATION SPECIFICATION:
 * ---------------------------------------------------------------------------
 * 1. PlateView Toolbar Button & Panel Mounting (wasm/app/src/plate/PlateView.tsx):
 *    Add a toolbar button to #plate-toolbar alongside Face Paint & Variable Layers:
 *    ```tsx
 *    import { TextPanel, useTextStore } from '../text';
 *    ...
 *    <button
 *      id=\"tool-text-btn\"
 *      data-testid=\"tool-text-btn\"
 *      className={`btn-tool ${useTextStore((s) => s.isOpen) ? 'active' : ''}`}
 *      onClick={() => {
 *        const store = useTextStore.getState();
 *        if (store.isOpen) {
 *          store.close();
 *        } else {
 *          store.openForAdd(selectedObjectId);
 *        }
 *      }}
 *      title=\"3D Text / Emboss tool\"
 *    >
 *      🔤 Text
 *    </button>
 *    ```
 *    Render `<TextPanel />` inside the PlateView root container alongside `<PaintToolsPanel />`
 *    and `<LayerHeightPanel />`:
 *    ```tsx
 *    <TextPanel />
 *    ```
 *
 * 2. Object List Context Menu (wasm/app/src/objectlist/ContextMenu.tsx & ObjectTreeItem.tsx):
 *    Add an "Edit 3D Text" option when right-clicking text volumes:
 *    ```tsx
 *    import { useTextStore } from '../text';
 *    ...
 *    {isTextVolume && (
 *      <div
 *        id=\"menu-item-edit-text\"
 *        data-testid=\"menu-item-edit-text\"
 *        className=\"context-menu-item\"
 *        onClick={() => {
 *          void useTextStore.getState().openForEdit(objectId, volumeId);
 *          onClose();
 *        }}
 *      >
 *        🔤 Edit 3D Text
 *      </div>
 *    )}
 *    ```
 *
 * 3. History / Undo-Redo & Scene Cache Hooks:
 *    - `useTextStore` automatically hooks into `usePlateStore.getState().refreshObjects()`
 *      and `useObjectListStore.getState().refreshTree()` after `addText` and `updateText`.
 *    - All engine work of the panel goes through `useHistoryStore.getState().edit()`: adding, live edits, applying and
 *      taking back. From the first live edit until it is applied or taken back, the text is the open edit of
 *      `store/changes.ts`: `changesSettled()` and every other edit settle it, undo and another project cancel it.
 * ---------------------------------------------------------------------------
 */

export * from './types';
export * from './textApi';
export * from './textStore';
export { TextPanel } from './TextPanel';
