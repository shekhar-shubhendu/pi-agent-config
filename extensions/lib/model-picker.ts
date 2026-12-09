/**
 * Shared searchable model picker.
 *
 * Used by `/review model` and `/advisor model` so both commands look and behave
 * the same: a fuzzy-filterable list of every known model, the current one
 * marked, and an explicit "(Use session default)" entry that clears the
 * override. In non-TUI modes it falls back to `ctx.ui.select()`.
 */
import {
  DynamicBorder,
  keyHint,
  rawKeyHint,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  fuzzyFilter,
  getSelectPageIndex,
  Input,
  Spacer,
  Text,
  type Focusable,
} from "@earendil-works/pi-tui";
import {
  buildSelectableModelItems,
  selectModelFromList,
  type ModelPick,
  type SelectableModelItem,
} from "./model-list.ts";

export interface SelectModelOptions {
  /** Dialog title, e.g. "Select reviewer model". */
  title: string;
  currentSpec: string | undefined;
  /** Pre-fills the search box (TUI) or filters the list (non-TUI). */
  initialQuery?: string;
}

export async function selectModel(
  ctx: ExtensionCommandContext,
  options: SelectModelOptions,
): Promise<ModelPick> {
  const { title, currentSpec, initialQuery = "" } = options;
  const items = buildSelectableModelItems(ctx.modelRegistry, currentSpec);

  if (ctx.mode !== "tui") {
    const query = initialQuery.trim();
    const filtered = query ? fuzzyFilter(items, query, (item) => item.searchText) : items;
    return selectModelFromList(items, filtered, currentSpec, (labels) => ctx.ui.select(title, labels));
  }
  const MAX_VISIBLE = 10;
  return await ctx.ui.custom<ModelPick>((tui, theme, keybindings, done) => {
    class ModelSelector extends Container implements Focusable {
      readonly capturesViewportInput = true;
      private readonly searchInput = new Input();
      private readonly listContainer = new Container();
      private filtered: SelectableModelItem[] = items;
      private selectedIndex = Math.max(0, items.findIndex((item) => item.spec === currentSpec));
      private _focused = false;

      constructor() {
        super();
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
        this.addChild(new Spacer(1));
        if (initialQuery) this.searchInput.setValue(initialQuery);
        this.searchInput.onSubmit = () => this.confirmSelection();
        this.addChild(this.searchInput);
        this.addChild(new Spacer(1));
        this.addChild(this.listContainer);
        this.addChild(new Spacer(1));
        this.addChild(
          new Text(
            rawKeyHint("↑↓", "navigate") +
              "  " +
              rawKeyHint("type", "filter") +
              "  " +
              keyHint("tui.select.confirm", "select") +
              "  " +
              keyHint("tui.select.cancel", "cancel"),
            1,
            0,
          ),
        );
        this.addChild(new Spacer(1));
        this.addChild(new DynamicBorder());
        this.applyFilter(initialQuery);
      }

      get focused(): boolean {
        return this._focused;
      }

      set focused(value: boolean) {
        this._focused = value;
        this.searchInput.focused = value;
      }

      private updateList(): void {
        this.listContainer.clear();
        if (this.filtered.length === 0) {
          this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
          return;
        }

        const startIndex = Math.max(
          0,
          Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filtered.length - MAX_VISIBLE),
        );
        const endIndex = Math.min(startIndex + MAX_VISIBLE, this.filtered.length);

        for (let i = startIndex; i < endIndex; i++) {
          const item = this.filtered[i];
          const isSelected = i === this.selectedIndex;
          const isCurrent = item.spec === currentSpec;
          const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
          const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
          const idText = isSelected ? theme.fg("accent", item.id) : item.id;
          const nameText = item.name ? theme.fg("muted", ` (${item.name})`) : "";
          const providerBadge = item.provider ? ` ${theme.fg("muted", `[${item.provider}]`)}` : "";
          this.listContainer.addChild(new Text(`${cursor}${currentMarker}${idText}${nameText}${providerBadge}`, 0, 0));
        }

        if (startIndex > 0 || endIndex < this.filtered.length) {
          this.listContainer.addChild(
            new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filtered.length})`), 0, 0),
          );
        }
      }

      private applyFilter(query: string): void {
        const trimmed = query.trim();
        this.filtered = trimmed ? fuzzyFilter(items, trimmed, (item) => item.searchText) : items;
        if (trimmed) {
          this.selectedIndex = 0;
        } else {
          const currentIdx = this.filtered.findIndex((item) => item.spec === currentSpec);
          this.selectedIndex = currentIdx >= 0 ? currentIdx : 0;
        }
        this.updateList();
      }

      private confirmSelection(): void {
        const item = this.filtered[this.selectedIndex];
        if (!item) return;
        done({ cancelled: false, spec: item.spec, authConfigured: item.authConfigured });
      }

      handleInput(data: string): void {
        const pageIndex = getSelectPageIndex(keybindings, data, this.selectedIndex, this.filtered.length, MAX_VISIBLE);
        if (keybindings.matches(data, "tui.select.up")) {
          if (this.filtered.length === 0) return;
          this.selectedIndex = this.selectedIndex === 0 ? this.filtered.length - 1 : this.selectedIndex - 1;
          this.updateList();
          tui.requestRender();
        } else if (keybindings.matches(data, "tui.select.down")) {
          if (this.filtered.length === 0) return;
          this.selectedIndex = this.selectedIndex === this.filtered.length - 1 ? 0 : this.selectedIndex + 1;
          this.updateList();
          tui.requestRender();
        } else if (pageIndex !== undefined) {
          if (this.filtered.length === 0) return;
          this.selectedIndex = pageIndex;
          this.updateList();
          tui.requestRender();
        } else if (keybindings.matches(data, "tui.select.confirm")) {
          this.confirmSelection();
        } else if (keybindings.matches(data, "tui.select.cancel")) {
          done({ cancelled: true });
        } else {
          const prev = this.searchInput.getValue();
          this.searchInput.handleInput(data);
          const next = this.searchInput.getValue();
          if (next !== prev) this.applyFilter(next);
          tui.requestRender();
        }
      }
    }

    return new ModelSelector();
  });
}
