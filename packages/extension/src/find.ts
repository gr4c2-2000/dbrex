/**
 * "Where is the thing called roughly this?"
 *
 * A warehouse has more tables than anyone remembers the database of, and the
 * schema tree only answers that if you already know which node to expand. This
 * asks the daemon instead: one `search` call per keystroke's worth of typing,
 * answered from `information_schema` where the engine has one and by a bounded
 * crawl where it does not.
 *
 * The old version of this file searched the extension's own browse cache and
 * told the user to "expand a connection in the Schema view, then search
 * again". That advice could not work: the tree called `browse` on the client
 * directly and never populated the cache the search read, so the only thing
 * that ever filled it was typing SQL and waiting for completion. The index is
 * now the daemon's problem, which is also the only place that can answer
 * without a round trip per node.
 *
 * Matching is ours rather than VSCode's, which is why every item carries
 * `alwaysShow`. A quick pick re-filters its items against what is typed, and
 * that filter has no idea what a regular expression is: left on, it would hide
 * every hit of `^fact_` the moment the daemon returned them.
 */

import * as vscode from 'vscode';
import type { DbRexClient } from '@dbrex/client';
import { DbRexError, messageOf, type BrowseNode, type SearchHit, type SearchMode } from '@dbrex/core';

/** Long enough that a typed word is one search, short enough to feel live. */
const DEBOUNCE_MS = 180;

/** Kinds a search answers with, with and without columns. */
const RELATIONS: readonly BrowseNode['kind'][] = ['table', 'view', 'object'];
const WITH_COLUMNS: readonly BrowseNode['kind'][] = [...RELATIONS, 'column'];

interface Item extends vscode.QuickPickItem {
  readonly hit: SearchHit;
}

interface Mode {
  readonly matching: SearchMode;
  readonly columns: boolean;
  /** True searches every connection the daemon has open, not just the active one. */
  readonly everywhere: boolean;
}

/**
 * The three toggles, rebuilt whenever the mode changes so their icon and
 * tooltip say what clicking them will do.
 *
 * Held as objects and compared by identity in `onDidTriggerButton`: VSCode
 * hands back the button it was given, and matching on a tooltip would break
 * the moment two tooltips read alike.
 */
function buttonsFor(mode: Mode): {
  readonly matching: vscode.QuickInputButton;
  readonly columns: vscode.QuickInputButton;
  readonly scope: vscode.QuickInputButton;
} {
  return {
    matching: {
      iconPath: new vscode.ThemeIcon(mode.matching === 'regex' ? 'regex' : 'search'),
      tooltip: mode.matching === 'regex'
        ? 'Matching: regular expression — click for fuzzy'
        : 'Matching: fuzzy — click for regular expression',
    },
    columns: {
      iconPath: new vscode.ThemeIcon(mode.columns ? 'symbol-field' : 'table'),
      tooltip: mode.columns
        ? 'Searching tables, views, files and columns — click to leave columns out'
        : 'Searching tables, views and files — click to include columns',
    },
    scope: {
      iconPath: new vscode.ThemeIcon(mode.everywhere ? 'library' : 'database'),
      tooltip: mode.everywhere
        ? 'Searching every open connection — click for the active one only'
        : 'Searching the active connection — click for every open one',
    },
  };
}

function qualified(hit: SearchHit): string {
  return [...hit.path, hit.node.name].join('.');
}

export function registerFind(
  connect: () => Promise<DbRexClient>,
  activeName: () => string | undefined,
  insert: (text: string) => Promise<void>,
): vscode.Disposable {
  return vscode.commands.registerCommand('dbrex.findInSchema', async () => {
    const picker = vscode.window.createQuickPick<Item>();
    let mode: Mode = { matching: 'fuzzy', columns: false, everywhere: false };

    /**
     * Only the newest search may write to the list.
     *
     * Searches are cancelled by being ignored: the daemon has no cancel for a
     * metadata read, and a slow one landing after a faster later one would
     * otherwise replace the answer to what is currently typed with the answer
     * to what was typed two keystrokes ago.
     */
    let issued = 0;
    let timer: NodeJS.Timeout | undefined;

    const describe = (extra?: string): string => {
      const parts = [
        mode.matching === 'regex' ? 'regex' : 'fuzzy',
        mode.columns ? 'with columns' : 'tables, views, files',
        mode.everywhere ? 'every open connection' : activeName() ?? 'every open connection',
      ];
      return extra === undefined ? parts.join('  ·  ') : `${parts.join('  ·  ')}  ·  ${extra}`;
    };

    const run = async (pattern: string): Promise<void> => {
      const mine = ++issued;
      if (pattern.trim().length === 0) {
        picker.items = [];
        picker.busy = false;
        picker.title = describe();
        return;
      }

      picker.busy = true;
      try {
        const active = activeName();
        const client = await connect();
        const found = await client.call({
          op: 'search',
          pattern,
          mode: mode.matching,
          kinds: mode.columns ? WITH_COLUMNS : RELATIONS,
          // An explicit connection is consent to open it; no connection named
          // means the daemon only searches what is already connected.
          ...(mode.everywhere || active === undefined ? {} : { connections: [active] }),
        });
        if (mine !== issued) return;

        picker.items = found.hits.map(hit => ({
          hit,
          label: qualified(hit),
          description: `${hit.node.kind}  ·  ${hit.connection}`,
          // Ours is the ranking that matters; the quick pick's own filter must
          // not reorder or hide it.
          alwaysShow: true,
          ...(hit.node.detail === undefined ? {} : { detail: hit.node.detail }),
        }));

        const notes: string[] = [];
        if (found.truncated) notes.push('more hits than shown — narrow the pattern');
        if (found.incomplete) notes.push('searched as far as the budget allowed');
        // Named rather than counted: "two not connected" is not actionable,
        // and which ones is the thing the user can do something about.
        const skipped = found.failures.map(failure => failure.connection);
        if (skipped.length > 0) notes.push(`not searched: ${skipped.join(', ')}`);
        picker.title = describe(notes.length === 0 ? undefined : notes.join('  ·  '));
      } catch (e) {
        if (mine !== issued) return;
        picker.items = [];
        // A half-typed regex is a normal keystroke on the way to a whole one,
        // so it belongs next to the input and not in an error box.
        picker.title = DbRexError.is(e) && e.code === 'config'
          ? describe(e.message)
          : describe(messageOf(e));
      } finally {
        if (mine === issued) picker.busy = false;
      }
    };

    const schedule = (pattern: string): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { void run(pattern); }, DEBOUNCE_MS);
    };

    let buttons = buttonsFor(mode);
    const refreshButtons = (): void => {
      buttons = buttonsFor(mode);
      picker.buttons = [buttons.matching, buttons.columns, buttons.scope];
    };

    picker.placeholder = 'Table, view, column or file name — or a regular expression';
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    picker.title = describe();
    refreshButtons();

    picker.onDidChangeValue(schedule);

    picker.onDidTriggerButton(button => {
      if (button === buttons.matching) {
        mode = { ...mode, matching: mode.matching === 'regex' ? 'fuzzy' : 'regex' };
      } else if (button === buttons.columns) {
        mode = { ...mode, columns: !mode.columns };
      } else if (button === buttons.scope) {
        mode = { ...mode, everywhere: !mode.everywhere };
      } else {
        return;
      }
      refreshButtons();
      // Re-run at once: a toggle is a deliberate act and has nothing to debounce.
      void run(picker.value);
    });

    picker.onDidAccept(() => {
      const picked = picker.selectedItems[0];
      picker.hide();
      if (picked === undefined) return;
      // The name, not a whole statement: the cursor is usually already inside a
      // FROM or a SELECT list. The tree's own command inserts a full SELECT.
      void insert(picked.hit.node.insert ?? picked.hit.node.name);
    });

    picker.onDidHide(() => {
      if (timer !== undefined) clearTimeout(timer);
      picker.dispose();
    });

    picker.show();
  });
}
