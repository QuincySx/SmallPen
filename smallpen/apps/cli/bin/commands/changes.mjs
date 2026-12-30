import { designChanges, designChangesText, listTokenThemes, SmallPenError } from "@smallpen/core";
import { BATCH_HISTORY_LIMITS, openRevisionSnapshot, readBatchHistory } from "@smallpen/local-package";
import { flag, option, pagination } from "../lib/args.mjs";
import { pageItems } from "../lib/output.mjs";
import { readWithDesignWarnings } from "../lib/workspace.mjs";

// changes: what changed since a revision the agent saw, by name. Every
// revision a read or write reported is remembered with its files, so the
// earlier state is opened and compared; nothing is stored for the agent.
function idNames(snapshots, ids) {
  const names = new Set();
  for (const id of ids) {
    let name;
    for (const snapshot of snapshots) {
      if (!snapshot) continue;
      name =
        snapshot.domain.tokens.get(id)?.path ??
        snapshot.domain.componentSets.get(id)?.name ??
        snapshot.manifest.entries.screens
          .map((entry) => snapshot.entries[entry])
          .find((screen) => screen.id === id)?.name ??
        listTokenThemes(snapshot).find((theme) => theme.id === id)?.path;
      if (name) break;
    }
    if (name) names.add(name);
  }
  return [...names];
}

// Compare each visible write with its own previous revision. Multiple
// writes can return to the same revision from different starting points.
async function recentDesignChanges(snapshot, entries) {
  const result = new Map();
  for (const entry of entries) {
    try {
      const [older, newer] = await Promise.all([
        openRevisionSnapshot(snapshot, entry.baseRevision),
        entry.revision === snapshot.revision ? snapshot : openRevisionSnapshot(snapshot, entry.revision),
      ]);
      if (!older || !newer) continue;
      result.set(entry, designChanges(older, newer).map((change) =>
        [change.name, change.element].filter(Boolean).join(" / ")));
    } catch {
      // An unreadable revision leaves this write's ids as its description.
    }
  }
  return result;
}

function changesPage(entries, packagePath, args, since) {
  // A comparison has always returned all changes unless the caller asks
  // for a page. Recent history uses the usual page size.
  if (since !== undefined && !flag(args, "--limit") && !flag(args, "--offset"))
    return { items: entries, nextOperations: [] };
  const { items, page } = pageItems(entries, pagination(args));
  const nextOperations = [];
  if (page.hasMore) {
    nextOperations.push({
      operation: "smallpen.changes",
      argv: [
        "changes", packagePath,
        ...(since === undefined ? [] : ["--since", since]),
        "--limit", String(page.limit), "--offset", String(page.offset + items.length),
        ...(flag(args, "--full") ? ["--full"] : []),
        "--json",
      ],
    });
  }
  return { items, page, nextOperations };
}

export async function changesCommand(packagePath, args) {
  return readWithDesignWarnings(packagePath, workspace => workspaceChanges(packagePath, args, workspace));
}

async function workspaceChanges(packagePath, args, workspace) {
  const since = option(args, "--since");
  const { product } = workspace;
  const foundation =
    workspace.foundation && workspace.foundation !== product ? workspace.foundation : undefined;
  const packages = [product, foundation].filter(Boolean);
  const histories = await Promise.all(
    packages.map((snapshot) => readBatchHistory(snapshot.locator ?? packagePath)),
  );
  const revisions = {
    mode: since === undefined ? "history" : "diff",
    revision: product.revision,
    ...(foundation ? { foundationRevision: foundation.revision } : {}),
    historyWindow: packages.map((snapshot, index) => ({
      packageId: snapshot.manifest.packageId,
      ...BATCH_HISTORY_LIMITS,
      retainedBatches: histories[index].length,
      incompleteBatches: histories[index].filter((entry) => entry.history?.status === "partial").length,
      oldestRevision: histories[index][0]?.baseRevision,
      newestRevision: histories[index].at(-1)?.revision,
    })),
  };
  if (since === undefined) {
    const history = histories.flat().sort((left, right) => String(right.committedAt).localeCompare(String(left.committedAt)));
    const { items, page, nextOperations } = changesPage(history, packagePath, args);
    // A write that only touched bookkeeping (the App's active theme, a
    // text's measured width) changed nothing in the design: it lists none.
    const designed = await recentDesignChanges(product, items);
    const recent = items.map((entry) => ({
      at: entry.committedAt,
      by: entry.source,
      changed: (designed.get(entry) ?? idNames(packages, entry.affectedIds)).slice(0, 8),
      before: entry.baseRevision,
    }));
    return {
      ...revisions,
      recent,
      page,
      nextOperations,
      note: "Recent batches exclude direct file edits. Use --since REVISION to see net design changes, including file edits." +
        (page.hasMore || page.offset ? " Each page reads the latest history. New saves can shift offsets." : ""),
    };
  }
  // Every revision a read or write reported is remembered with its files;
  // compare that state with the current one, however the files changed.
  const same = since === product.revision || since === foundation?.revision;
  const productThen = same ? product : await openRevisionSnapshot(product, since);
  if (!productThen)
    throw new SmallPenError(
      "unknown_revision",
      "This revision is missing from local history or could not be verified. Read the current design with view.",
      {
        currentRevision: product.revision,
        historyWindow: revisions.historyWindow,
        nextOperations: [
          { argv: ["view", packagePath, "--as", "text", "--json"], operation: "smallpen.view" },
        ],
      },
    );
  const changes = same ? [] : designChanges(productThen, product);
  const { items: shown, page, nextOperations } = changesPage(changes, packagePath, args, since);
  let note;
  if (same) note = "The revisions match. Edits undone in between leave no net changes.";
  else if (!changes.length) note = "The file revision changed, but no design differences were recognized. Reread the affected files before editing.";
  else if (shown.length < changes.length)
    note = `Showing ${shown.length} of ${changes.length} net design changes. Each page compares with the latest revision. Start over if it changes.`;
  // Direct file edits produce snapshots but no batch record. Only attribute
  // saves when the retained ledger contains a boundary for this baseline.
  const history = histories[0];
  const boundary = history.findLastIndex((entry) => entry.baseRevision === since || entry.revision === since);
  const later = boundary < 0 ? [] : history.slice(history[boundary].revision === since ? boundary + 1 : boundary);
  const appSaves = later.filter((entry) => entry.source === "app").length;
  // Display names can contain the same parentheses as a platform or variant.
  // Only use selectors recorded by the diff for targets that still exist.
  const firstPage = shown.find(change => change.target?.page)?.target;
  const firstComponent = shown.find(change => change.target?.component)?.target;
  return {
    ...revisions,
    since,
    // How many of these changes people saved in the App (the rest are file
    // edits).
    ...(appSaves ? { appSaves } : {}),
    changeCount: changes.length,
    ...(page ? { page } : {}),
    text: !shown.length && changes.length
      ? `${changes.length} net design change${changes.length === 1 ? "" : "s"}.`
      : designChangesText(shown),
    ...(note ? { note } : {}),
    ...(flag(args, "--full") ? { changes: shown } : {}),
    nextOperations: [
      ...nextOperations,
      ...(firstPage
        ? [{ argv: ["view", packagePath, "--page", firstPage.page, ...(firstPage.platform ? ["--platform", firstPage.platform] : []), "--as", "png", "--json"], operation: "smallpen.view" }]
        : []),
      ...(firstComponent
        ? [{ argv: ["view", packagePath, "--component", firstComponent.component, ...(firstComponent.variant ? ["--variant", firstComponent.variant] : []), "--as", "png", "--json"], operation: "smallpen.view" }]
        : []),
    ],
  };
}
