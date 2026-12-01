import { Banner } from "@astryxdesign/core/Banner";
import { Card } from "@astryxdesign/core/Card";
import { HStack } from "@astryxdesign/core/HStack";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { VStack } from "@astryxdesign/core/VStack";
import {
  addDays,
  classify,
  type Dataset,
  dayLabel,
  daysBetween,
  formatRs,
  isClosed,
  karachiNow,
  monthLabel,
  monthOf,
  parseRs,
  rememberRule,
  trackingStart,
} from "@marqum/core";
import type { Flow, Transaction } from "@marqum/schema";
import { ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { enqueue, newId } from "../lib/commands.ts";
import { monthName } from "../lib/months.ts";
import { activeSubscriptions, kindFor } from "../lib/recurring.ts";
import { deleteUnverified } from "../lib/restore.ts";
import { toast } from "../lib/toast.ts";
import { escapeRegex, FLOW_LABEL, IN_FLOWS, lookup, OUT_FLOWS, timeOf, txnTitle } from "../lib/view.ts";
import { CategoryPicker } from "./category-picker.tsx";
import { useDataset } from "./dataset-provider.tsx";
import { Money } from "./money.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmButton } from "./ui/confirm-button.tsx";
import { Chip, Segmented, Switch } from "./ui/controls.tsx";
import { Field, Input, MoneyInput } from "./ui/input.tsx";
import { Sheet } from "./ui/sheet.tsx";

/** Tag a transaction: reason (suggests a category as you type), category, flow, links, "always". */
export function TagSheet({ txn, onClose }: { txn: Transaction | null; onClose: () => void }) {
  const ds = useDataset();
  // Tapping a linked transaction switches the sheet to it.
  // remembers which opened transaction the jump belongs to, so opening another one starts fresh
  const [jump, setJumpState] = useState<{ from: string; to: string } | null>(null);
  const setJump = (to: string) => txn && setJumpState({ from: txn.id, to });
  const target = jump && jump.from === txn?.id ? jump.to : null;
  const shown = (target && ds?.transactions.find((t) => t.id === target)) || txn;
  return (
    <Sheet
      purpose="form"
      open={txn !== null}
      onOpenChange={(o) => !o && onClose()}
      title={
        shown && ds
          ? `${formatRs(shown.amount, { sign: shown.amount > 0 })} · ${txnTitle(shown, lookup(ds))}`
          : ""
      }
      description={
        shown && ds
          ? `${dayLabel(shown.occurred_at.slice(0, 10))}, ${timeOf(shown.occurred_at)} · ${ds.accounts.find((a) => a.id === shown.account_id)?.name ?? ""}`
          : undefined
      }
    >
      {shown && ds ? <TagForm key={shown.id} ds={ds} txn={shown} onDone={onClose} onJump={setJump} /> : null}
    </Sheet>
  );
}

/** The other side of a payback link: the expense a payback is for, or the paybacks an expense got. */
function LinkedTxns({
  ds,
  txn,
  linked,
  onJump,
}: {
  ds: Dataset;
  txn: Transaction;
  linked: string | null;
  onJump: (id: string) => void;
}) {
  const l = lookup(ds);
  const rows = [
    ...(linked ? ds.transactions.filter((t) => t.id === linked && !t.deleted) : []),
    ...ds.transactions.filter((t) => !t.deleted && t.flow === "reimbursement" && t.linked_txn_id === txn.id),
  ];
  if (rows.length === 0) return null;
  return (
    <VStack gap={1} data-testid="linked-txns">
      <Text type="label">{txn.flow === "reimbursement" ? "Pays back" : "Paid back by"}</Text>
      <Card variant="muted" padding={0}>
        <List hasDividers density="compact">
          {rows.map((t) => (
            <ListItem
              key={t.id}
              onClick={() => onJump(t.id)}
              label={txnTitle(t, l)}
              description={dayLabel(t.occurred_at.slice(0, 10))}
              endContent={
                <HStack gap={1} vAlign="center">
                  <Money value={Math.abs(t.amount)} {...(t.amount > 0 ? { tone: "pos" as const } : {})} />
                  <ChevronRight size={16} aria-hidden />
                </HStack>
              }
            />
          ))}
        </List>
      </Card>
    </VStack>
  );
}

function TagForm({
  ds,
  txn,
  onDone,
  onJump,
}: {
  ds: Dataset;
  txn: Transaction;
  onDone: () => void;
  onJump: (id: string) => void;
}) {
  const [reason, setReason] = useState(txn.reason ?? "");
  const [category, setCategory] = useState<string | null>(txn.category_id);
  const [picked, setPicked] = useState(txn.category_id !== null);
  const [flow, setFlow] = useState<Flow>(txn.flow);
  // a payment linked to a loan you since deleted shows as not linked
  const [loanId, setLoanId] = useState<string | null>(
    txn.loan_id && ds.loans.some((x) => x.id === txn.loan_id) ? txn.loan_id : null,
  );
  const [linked, setLinked] = useState<string | null>(txn.linked_txn_id);
  const [remember, setRemember] = useState(false);
  const [counterparty, setCounterparty] = useState<string | null>(txn.counterparty_id);
  const subscriptions = activeSubscriptions(ds);
  const pickedSub = subscriptions.find(
    (r) => r.category_id === category && (r.counterparty_id === null || r.counterparty_id === counterparty),
  );
  // unverified rows: the amount (same direction), time and wallet can be fixed
  const editable = txn.status !== "verified" && txn.source !== "system";
  const [fixAmount, setFixAmount] = useState(String(Math.abs(txn.amount) / 100));
  const [fixAt, setFixAt] = useState(txn.occurred_at);
  const [fixWallet, setFixWallet] = useState(txn.account_id);
  const fixedPaisa = parseRs(fixAmount);
  const newAmount = fixedPaisa ? (txn.amount < 0 ? -Math.abs(fixedPaisa) : Math.abs(fixedPaisa)) : null;
  const factsChanged =
    editable &&
    newAmount !== null &&
    (newAmount !== txn.amount || fixAt !== txn.occurred_at || fixWallet !== txn.account_id);
  const factsValid = !editable || (newAmount !== null && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(fixAt));
  const closed = isClosed(ds, monthOf(txn.occurred_at));
  const backing = ds.recurring.find((r) => r.source_txn_id === txn.id && r.active);
  const [repeats, setRepeats] = useState<"no" | "monthly" | "yearly">(backing?.cadence ?? "no");
  const [repeatAmount, setRepeatAmount] = useState(String((backing?.amount ?? Math.abs(txn.amount)) / 100));

  const suggestion = useMemo(
    () =>
      classify(ds, {
        account_id: txn.account_id,
        amount: txn.amount,
        description: txn.description,
        reason: reason || null,
        bank_type: txn.bank_type,
      }),
    [ds, txn, reason],
  );
  // Reason auto-suggests a category until you pick one yourself.
  useEffect(() => {
    if (!picked && suggestion.category_id) setCategory(suggestion.category_id);
  }, [picked, suggestion.category_id]);

  // A transfer's rule includes the bank/wallet and direction, so "From Arqam · Meezan" (income) and
  // "From Arqam · NayaPay" (between wallets) never share a rule.
  const rule =
    rememberRule(txn.description) ??
    (reason.trim()
      ? { pattern: escapeRegex(reason.trim().toLowerCase()), label: `“${reason.trim()}”` }
      : null);
  const pattern = rule?.pattern ?? null;
  const flows = txn.amount < 0 ? OUT_FLOWS : IN_FLOWS;
  const loans = ds.loans.filter((l) => l.closed_on === null || l.id === loanId);
  // A payback rarely matches to the rupee, comes from someone other than the merchant, and can arrive before the
  // expense (a friend sends their share, then you pay the bill). Offer spends from 60 days either side, only in
  // the category you picked (by top-level category), exact amounts first, then the nearest in time.
  const candidates = useMemo(() => {
    const day = txn.occurred_at.slice(0, 10);
    const from = addDays(day, -60);
    const to = addDays(day, 60);
    const top = (id: string | null) => (id ? (id.split(".")[0] ?? id) : null);
    // a suggested (not chosen) category doesn't narrow the list
    const want = picked ? top(category) : null;
    const apart = (t: Transaction) => Math.abs(daysBetween(day, t.occurred_at.slice(0, 10)));
    const near = ds.transactions
      .filter(
        (t) =>
          t.id !== txn.id &&
          t.amount < 0 &&
          t.flow === "spend" &&
          t.occurred_at.slice(0, 10) >= from &&
          t.occurred_at.slice(0, 10) <= to &&
          (want === null || top(t.category_id) === want),
      )
      .sort(
        (a, b) =>
          Number(txn.amount + a.amount !== 0) - Number(txn.amount + b.amount !== 0) ||
          apart(a) - apart(b) ||
          b.occurred_at.localeCompare(a.occurred_at),
      )
      .slice(0, 20);
    const current = linked ? ds.transactions.find((t) => t.id === linked) : undefined;
    return current && !near.some((t) => t.id === current.id) ? [current, ...near] : near;
  }, [ds, txn, linked, category, picked]);
  /** "+Rs 300 extra" / "Rs 200 short" / "exact": the payback against the expense. */
  const diff = (t: Transaction) => {
    const d = txn.amount + t.amount;
    return d === 0 ? "exact" : d > 0 ? `${formatRs(d, { sign: true })} extra` : `${formatRs(-d)} short`;
  };
  const l = lookup(ds);
  const showCategory = flow === "spend" || flow === "fee" || flow === "reimbursement";

  /** "Repeats" turns this transaction into (or out of) a fixed charge. */
  async function saveRepeat() {
    if (txn.amount >= 0) return;
    if (repeats === "no") {
      if (backing) await enqueue("deleteRecurring", { recurring_id: backing.id });
      return;
    }
    const amount = parseRs(repeatAmount) ?? Math.abs(txn.amount);
    const cat = showCategory ? category : txn.category_id;
    await enqueue("upsertRecurring", {
      recurring_id: backing?.id ?? newId(),
      name: backing?.name ?? (reason.trim() || txnTitle(txn, lookup(ds))),
      account_id: txn.account_id,
      category_id: cat,
      counterparty_id: txn.counterparty_id,
      amount: Math.abs(amount),
      day_of_month: Number(txn.occurred_at.slice(8, 10)),
      active: true,
      cadence: repeats,
      month_of_year: repeats === "yearly" ? Number(txn.occurred_at.slice(5, 7)) : null,
      kind: backing?.kind ?? kindFor(ds, cat),
      source_txn_id: txn.id,
    });
  }

  const stopsTracking = txn.amount < 0 && repeats === "no" && backing !== undefined;
  const walletName = ds.accounts.find((a) => a.id === fixWallet)?.name ?? "";
  const saveLabel = [
    "Save",
    factsChanged && fixWallet !== txn.account_id ? `move to ${walletName}` : "",
    factsChanged && newAmount !== null && newAmount !== txn.amount ? `${formatRs(Math.abs(newAmount))}` : "",
    stopsTracking ? `stop tracking ${backing?.name ?? ""}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  // Offline first: Save closes the sheet at once and queues the change; the UI shows it straight away and sync
  // reconciles later. A closed-month edit is confirmed (fingerprint/passcode) by sync, never by this button.
  function save() {
    const linkedTxn =
      flow === "reimbursement" && linked ? ds.transactions.find((t) => t.id === linked) : undefined;
    const finalReason =
      reason.trim() || (linkedTxn ? `Payback for “${txnTitle(linkedTxn, lookup(ds))}”` : null);
    const tag = {
      txn_id: txn.id,
      reason: finalReason,
      category_id: showCategory ? category : null,
      ...(counterparty !== txn.counterparty_id ? { counterparty_id: counterparty } : {}),
      ...(closed
        ? {}
        : {
            flow,
            loan_id: flow === "loan_repay" || flow === "loan_in" ? loanId : null,
            linked_txn_id: flow === "reimbursement" ? linked : null,
            ...(remember && pattern ? { remember: { pattern } } : {}),
          }),
    };
    const facts =
      factsChanged && newAmount !== null
        ? { txn_id: txn.id, amount: newAmount, occurred_at: fixAt, account_id: fixWallet }
        : null;
    onDone();
    void (async () => {
      if (facts) await enqueue("editProvisional", facts);
      await saveRepeat();
      await enqueue("tagTransaction", tag);
    })().catch((e: unknown) =>
      toast({ tone: "error", title: "Couldn't save", detail: e instanceof Error ? e.message : String(e) }),
    );
  }

  return (
    <VStack
      as="form"
      gap={5}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      {closed ? (
        <Banner
          status="info"
          title={`${monthName(monthOf(txn.occurred_at))} is closed`}
          description="Saving asks for your fingerprint."
        />
      ) : null}
      {txn.source === "notification" && txn.status !== "verified" ? (
        <Text type="supporting" data-testid="from-notification">
          From notification · amount may change
        </Text>
      ) : null}
      {txn.description ? (
        <Text type="code" color="secondary" wordBreak="break-word">
          {txn.description}
        </Text>
      ) : null}

      {editable && !closed ? (
        <VStack gap={3} data-testid="fix-facts">
          <MoneyInput
            label={txn.amount < 0 ? "Spent" : "Received"}
            value={fixAmount}
            onChange={setFixAmount}
          />
          <Field label="When">
            <Input
              type="datetime-local"
              value={fixAt}
              min={`${trackingStart(ds)}T00:00`}
              max={karachiNow()}
              onChange={(e) => setFixAt(e.target.value)}
            />
          </Field>
          <Segmented
            label="Wallet"
            value={fixWallet}
            onValueChange={setFixWallet}
            options={ds.accounts.map((a) => ({ value: a.id, label: a.name }))}
          />
        </VStack>
      ) : null}

      <LinkedTxns ds={ds} txn={txn} linked={flow === "reimbursement" ? linked : null} onJump={onJump} />

      <TextInput
        label="Reason"
        value={reason}
        onChange={setReason}
        placeholder={flow === "reimbursement" ? "Empty = “Payback for …”" : "What was it for?"}
        enterKeyHint="done"
      />

      {!closed ? (
        <HStack gap={2} wrap="wrap" role="radiogroup" aria-label="Kind">
          {flows.map((f) => (
            <Chip key={f} selected={flow === f} onClick={() => setFlow(f)}>
              {FLOW_LABEL[f]}
            </Chip>
          ))}
        </HStack>
      ) : null}

      {showCategory && txn.amount < 0 && subscriptions.length > 0 ? (
        <VStack gap={2} data-testid="subscription-pick">
          <Text type="label">Subscription</Text>
          <HStack gap={2} wrap="wrap">
            {subscriptions.map((r) => (
              <Chip
                key={r.id}
                selected={pickedSub?.id === r.id}
                onClick={() => {
                  setPicked(true);
                  setCategory(r.category_id);
                  if (r.counterparty_id) setCounterparty(r.counterparty_id);
                  if (!reason.trim()) setReason(r.name);
                }}
              >
                {r.name}
              </Chip>
            ))}
          </HStack>
        </VStack>
      ) : null}

      {showCategory ? (
        <CategoryPicker
          ds={ds}
          value={category}
          suggested={suggestion.category_id}
          onChange={(id) => {
            setPicked(true);
            setCategory(id);
          }}
        />
      ) : null}

      {!closed && (flow === "loan_repay" || flow === "loan_in") ? (
        <Selector
          label={flow === "loan_repay" ? "Repays" : "Loan"}
          value={loanId ?? ""}
          onChange={(v) => setLoanId(v || null)}
          presentation="adaptive"
          width="100%"
          options={[
            { value: "", label: "Not linked" },
            ...loans.map((x) => ({
              value: x.id,
              label: `${x.lender} · ${x.purpose} · ${formatRs(x.principal)}`,
            })),
          ]}
        />
      ) : null}

      {!closed && flow === "reimbursement" ? (
        <Selector
          label="Pays back"
          value={linked ?? ""}
          onChange={(v) => {
            setLinked(v || null);
            // linking fills an empty category from the expense
            const exp = v ? ds.transactions.find((t) => t.id === v) : undefined;
            if (exp?.category_id && !category) {
              setPicked(true);
              setCategory(exp.category_id);
            }
          }}
          presentation="adaptive"
          width="100%"
          description={
            candidates.length === 0
              ? "No spends in this category within 60 days"
              : picked && category
                ? `Spends in ${lookup(ds).category.get(category.split(".")[0] ?? category)?.name ?? "this category"}, 60 days either side`
                : "Pick a category to narrow this down"
          }
          options={[
            { value: "", label: "Not linked" },
            ...candidates.map((t) => ({
              value: t.id,
              label: `${formatRs(-t.amount)} · ${txnTitle(t, l)} · ${dayLabel(t.occurred_at.slice(0, 10))} · ${diff(t)}`,
            })),
          ]}
        />
      ) : null}

      {txn.amount < 0 && (flow === "spend" || flow === "fee") ? (
        <VStack gap={2} data-testid="repeats">
          <Text type="label">
            Repeats
            {backing ? ` · tracked ${backing.cadence}` : ""}
          </Text>
          <Segmented
            label="Repeats"
            value={repeats}
            onValueChange={setRepeats}
            options={[
              { value: "no", label: "Once" },
              { value: "monthly", label: "Monthly" },
              { value: "yearly", label: "Yearly" },
            ]}
          />
          {repeats !== "no" ? (
            <MoneyInput
              label="Expected amount"
              value={repeatAmount}
              onChange={setRepeatAmount}
              description={`${repeats === "yearly" ? `Every ${monthLabel(monthOf(txn.occurred_at)).slice(0, 3)}` : "Every month"} · day ${Number(txn.occurred_at.slice(8, 10))}`}
            />
          ) : null}
        </VStack>
      ) : null}

      {!closed && pattern ? (
        <Switch
          id="remember-rule"
          checked={remember}
          onCheckedChange={setRemember}
          label="Always tag like this"
          text={`Always tag ${rule?.label ?? ""} like this`}
        />
      ) : null}

      <VStack gap={2}>
        {stopsTracking ? (
          <Text type="supporting" data-testid="stops-tracking">
            {`“${backing?.name}” is tracked as a ${backing?.cadence} charge. Saving with “Once” stops tracking it.`}
          </Text>
        ) : null}
        <Button type="submit" variant="primary" size="lg" width="full" disabled={!factsValid}>
          {saveLabel}
        </Button>
        {txn.status !== "verified" ? (
          <ConfirmButton
            label="Delete this unverified row"
            confirm={`Tap again: delete ${formatRs(Math.abs(txn.amount))} · ${txnTitle(txn, lookup(ds))}`}
            onConfirm={() => {
              void deleteUnverified(txn, ds);
              onDone();
            }}
          />
        ) : null}
      </VStack>
    </VStack>
  );
}
