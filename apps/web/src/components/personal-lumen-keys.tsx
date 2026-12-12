import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { addByokKey, deleteByokKey, listByokKeys, reorderByokKeys } from "../lib/byok";
import { Button } from "./button";
import { DataTable, TableBody, TableHead, Td, Th } from "./data-table";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

// Arrows at the ends of the list are aria-disabled rather than disabled, so a
// key moved there keeps keyboard focus.
const moveButtonClass = "inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-neutral-400";

export function PersonalLumenKeys({ initialKeys, loadError }: {
  initialKeys: Awaited<ReturnType<typeof listByokKeys>> | null;
  loadError: string | null;
}) {
  const [keys, setKeys] = useState(initialKeys);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [addError, setAddError] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [orderError, setOrderError] = useState("");
  // Announces each move to screen readers.
  const [orderStatus, setOrderStatus] = useState("");
  // The key the router uses: the first active one in the user's order.
  const firstActiveId = keys?.find((item) => item.status === "active")?.id;

  // The newest order not yet sent. Moves made while a save is in flight
  // replace it, so quick moves all land and only the latest order is sent.
  const unsentOrder = useRef<string[] | null>(null);
  const savingOrder = useRef(false);

  // Swaps a key with its neighbor and shows the new order right away.
  function move(index: number, offset: -1 | 1) {
    const target = index + offset;
    if (!keys || target < 0 || target >= keys.length) return;
    const reordered = [...keys];
    [reordered[index], reordered[target]] = [reordered[target]!, reordered[index]!];
    setKeys(reordered);
    setOrderError("");
    setOrderStatus(`Moved ${keys[index]!.label} to position ${target + 1} of ${keys.length}.`);
    unsentOrder.current = reordered.map((item) => item.id);
    void saveOrder();
  }

  async function saveOrder() {
    if (savingOrder.current) return;
    savingOrder.current = true;
    while (unsentOrder.current) {
      const ids = unsentOrder.current;
      unsentOrder.current = null;
      try {
        await reorderByokKeys({ data: { ids } });
      } catch (error) {
        setOrderStatus("");
        setOrderError(error instanceof Error ? error.message : "Couldn't change the key order. Try again.");
        // Show the order the router actually uses, unless a key was moved
        // again meanwhile. That newer order is sent next.
        const saved = await listByokKeys().catch(() => null);
        if (saved && !unsentOrder.current) setKeys(saved);
      }
    }
    savingOrder.current = false;
  }

  return (
    <section className="mt-10 border-t border-neutral-200 pt-8" aria-labelledby="personal-lumen-heading">
      <Dialog open={adding} onOpenChange={(open) => {
        if (saving) return;
        setAdding(open);
        if (!open) {
          setLabel("");
          setKey("");
          setAddError("");
        }
      }}>
        <div className="mb-6 flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div className="max-w-[640px]">
            <h2 id="personal-lumen-heading" className="text-base font-medium">Personal Lumen keys</h2>
            <p className="mt-1 text-sm text-neutral-500">Use your own <a href="https://lumen.ncsa.illinois.edu" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-neutral-800">Lumen</a> key when you run out of usage. Usage is billed to your Lumen account. The first active key in the list is used.</p>
          </div>
          <DialogTrigger asChild>
            <Button disabled={keys === null}>
              <Plus size={13} aria-hidden="true" />
              Add Lumen key
            </Button>
          </DialogTrigger>
        </div>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader className="text-left">
            <DialogTitle className="font-medium">Add Lumen key</DialogTitle>
            <DialogDescription>Paste a key from your Lumen account. We'll verify it before adding it.</DialogDescription>
          </DialogHeader>
          <form className="grid gap-5" onSubmit={async (event) => {
            event.preventDefault();
            if (saving || !label.trim() || !key.trim()) return;
            setSaving(true);
            setAddError("");
            try {
              const created = await addByokKey({ data: { label: label.trim(), key: key.trim() } });
              setKeys((current) => [...(current ?? []), created]);
              setAdding(false);
              setLabel("");
              setKey("");
            } catch (error) {
              setAddError(error instanceof Error ? error.message : "Couldn't add the key. Try again.");
            } finally {
              setSaving(false);
            }
          }}>
            <div className="flex flex-col gap-2">
              <label htmlFor="lumen-key-name" className="text-xs font-medium">Key name</label>
              <input id="lumen-key-name" required disabled={saving} maxLength={80} value={label} onChange={(event) => setLabel(event.target.value)} placeholder="e.g. Personal Lumen"
                className="h-9 rounded-[5px] border border-neutral-300 bg-white px-2.5 text-[13px] outline-none placeholder:text-neutral-400 focus-visible:border-neutral-500" />
            </div>
            <div className="flex flex-col gap-2">
              <label htmlFor="lumen-key-token" className="text-xs font-medium">Lumen API key</label>
              <input id="lumen-key-token" type="password" autoComplete="off" spellCheck={false} required disabled={saving} maxLength={4096} value={key} onChange={(event) => setKey(event.target.value)} placeholder="sk_...."
                className="h-9 rounded-[5px] border border-neutral-300 bg-white px-2.5 text-[13px] outline-none placeholder:text-neutral-400 focus-visible:border-neutral-500" />
            </div>
            {addError && <p role="alert" className="text-xs text-red-700">{addError}</p>}
            <DialogFooter>
              <DialogClose asChild>
                <button type="button" disabled={saving} className="min-h-8 cursor-pointer rounded-[7px] border border-neutral-200 bg-white px-3 text-xs text-neutral-600 hover:bg-neutral-50">Cancel</button>
              </DialogClose>
              <Button type="submit" disabled={saving || !label.trim() || !key.trim()}>{saving ? "Verifying…" : "Add key"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {orderError && <p role="alert" className="mb-4 text-sm text-red-700">{orderError}</p>}
      <p role="status" className="sr-only">{orderStatus}</p>

      {keys === null ? <p role="alert" className="text-sm text-red-700">{loadError} Reload the page to try again.</p> : (
        <DataTable variant="lumen-keys" minWidth={816} caption="Personal Lumen keys in the order they are used, with their name, masked token, creation date, and status.">
          <TableHead>
            <Th pad="start" className="px-6 font-normal">Name</Th>
            <Th className="px-5 font-normal">Token</Th>
            <Th className="px-5 font-normal">Created at</Th>
            <Th align="right" className="font-normal">Status</Th>
            <Th><span className="sr-only">Actions</span></Th>
          </TableHead>
          <TableBody
            rows={keys}
            rowKey={(item) => item.id}
            columns={5}
            empty="No personal Lumen keys added yet."
            renderRow={(item, index) => (
              <>
                <Td pad="start" className="flex h-10 min-w-0 items-center gap-2 px-6">
                  <span className="block truncate" title={item.label}>{item.label}</span>
                  {keys.length > 1 && item.id === firstActiveId && <span className="shrink-0 rounded border border-neutral-200 bg-neutral-100 px-1.5 py-0.5 text-[10px] leading-none text-neutral-500">Used first</span>}
                </Td>
                <Td className="flex h-10 items-center px-5">
                  <code className="whitespace-nowrap rounded-[5px] border border-neutral-200/70 bg-neutral-100 px-2 py-1 font-mono text-xs text-neutral-500">••••••••••••{item.lastFive}</code>
                </Td>
                <Td className="flex h-10 items-center whitespace-nowrap px-5 text-neutral-500">
                  <time dateTime={new Date(item.createdAt).toISOString()}>{dateFormatter.format(new Date(item.createdAt))}</time>
                </Td>
                <Td align="right" className="flex h-10 items-center justify-end gap-1.5 text-xs" title={item.status === "active" ? undefined : "Lumen rejected this key. Remove it and add a valid key."}>
                  <span aria-hidden="true" className={`size-1.5 rounded-full ${item.status === "active" ? "bg-green-600" : "bg-amber-500"}`} />
                  {item.status === "active" ? "Active" : "Invalid"}
                </Td>
                <Td align="right" pad="end" className="flex h-10 items-center justify-end pl-1 pr-3">
                    {keys.length > 1 && <>
                      <button type="button" aria-label={`Move ${item.label} up`} title="Move up" aria-disabled={index === 0} onClick={() => move(index, -1)} className={moveButtonClass}>
                        <ArrowUp size={14} aria-hidden="true" />
                      </button>
                      <button type="button" aria-label={`Move ${item.label} down`} title="Move down" aria-disabled={index === keys.length - 1} onClick={() => move(index, 1)} className={moveButtonClass}>
                        <ArrowDown size={14} aria-hidden="true" />
                      </button>
                    </>}
                    <Dialog open={deletingId === item.id} onOpenChange={(open) => {
                      if (deleting) return;
                      setDeletingId(open ? item.id : null);
                      setDeleteError("");
                    }}>
                      <DialogTrigger asChild>
                        <button type="button" aria-label={`Remove ${item.label}`} title="Remove key" className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-neutral-400 hover:bg-red-50 hover:text-red-600">
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      </DialogTrigger>
                      <DialogContent className="sm:max-w-[420px]">
                        <DialogHeader className="text-left">
                          <DialogTitle className="font-medium">Remove Lumen key?</DialogTitle>
                          <DialogDescription>The key &quot;{item.label}&quot; will no longer be available as a fallback.</DialogDescription>
                        </DialogHeader>
                        {deleteError && <p role="alert" className="text-xs text-red-700">{deleteError}</p>}
                        <DialogFooter>
                          <DialogClose asChild>
                            <button type="button" disabled={deleting} className="min-h-8 cursor-pointer rounded-[7px] border border-neutral-200 bg-white px-3 text-xs text-neutral-600 hover:bg-neutral-50">Cancel</button>
                          </DialogClose>
                          <Button variant="destructive" disabled={deleting} onClick={async () => {
                            if (deleting) return;
                            setDeleting(true);
                            setDeleteError("");
                            try {
                              await deleteByokKey({ data: { id: item.id } });
                              setKeys((current) => current?.filter((existing) => existing.id !== item.id) ?? []);
                              setDeletingId(null);
                            } catch (error) {
                              setDeleteError(error instanceof Error ? error.message : "Couldn't remove the key. Try again.");
                            } finally {
                              setDeleting(false);
                            }
                          }}>{deleting ? "Removing…" : "Remove key"}</Button>
                        </DialogFooter>
                      </DialogContent>
                    </Dialog>
                </Td>
              </>
            )}
          />
        </DataTable>
      )}
    </section>
  );
}
