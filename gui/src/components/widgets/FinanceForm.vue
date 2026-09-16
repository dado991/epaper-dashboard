<script setup lang="ts">
import { ref } from 'vue';

// A single editable holding row. `symbol` is required; `label` is an optional
// display override and `quantity` an optional held amount that enables the
// wallet-total contribution. Mirrors HoldingConfig on the backend
// (backend/src/modules/widgets/providers/finance.ts). The editor keeps every
// field as a string so the inputs bind cleanly; buildConfig() drops empty rows
// and omits the blank/invalid optionals on save.
interface HoldingRow {
  symbol: string;
  label: string;
  // Bound to an <input type="number"> whose v-model yields a number when the
  // user types and '' when cleared; pre-population (toRow) seeds it as a string.
  quantity: string | number;
}

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const apiKey = ref((props.initialConfig.apiKey as string) || '');

// Pre-populate the holding rows from initialConfig. Each stored holding carries
// a symbol plus optional label/quantity; quantity is coerced to a string for
// the number input so it round-trips through the editor.
function toRow(holding: unknown): HoldingRow {
  const h = (holding as Record<string, unknown>) || {};
  return {
    symbol: typeof h.symbol === 'string' ? h.symbol : '',
    label: typeof h.label === 'string' ? h.label : '',
    quantity: typeof h.quantity === 'number' ? String(h.quantity) : '',
  };
}

const initialHoldings = Array.isArray(props.initialConfig.holdings)
  ? (props.initialConfig.holdings as unknown[]).map(toRow)
  : [];

// Always start with at least one row so the editor is usable for a new widget.
const holdings = ref<HoldingRow[]>(initialHoldings.length ? initialHoldings : [emptyRow()]);

function emptyRow(): HoldingRow {
  return { symbol: '', label: '', quantity: '' };
}

function addHolding() {
  holdings.value.push(emptyRow());
}

function removeHolding(index: number) {
  holdings.value.splice(index, 1);
  // Keep at least one row present for editing.
  if (holdings.value.length === 0) {
    holdings.value.push(emptyRow());
  }
}

// Emits the FinanceConfig contract: apiKey plus an ordered holdings list. Only
// holdings with a non-empty symbol are kept. The optional label is omitted when
// blank; the optional quantity is parsed with Number() and omitted when blank
// or not a finite number so the stored config stays lean.
function buildConfig(): Record<string, unknown> {
  const resolvedHoldings = holdings.value
    .map((row) => ({
      symbol: row.symbol.trim(),
      label: row.label.trim(),
      // The quantity input is type="number", so v-model may hand us a number
      // (fresh input) or a string (pre-populated via toRow); normalize to a
      // string before trimming so both paths behave the same.
      quantity: String(row.quantity ?? '').trim(),
    }))
    .filter((row) => row.symbol.length > 0)
    .map((row) => {
      const holding: Record<string, unknown> = { symbol: row.symbol };
      if (row.label) {
        holding.label = row.label;
      }
      if (row.quantity) {
        const quantity = Number(row.quantity);
        if (!Number.isNaN(quantity)) {
          holding.quantity = quantity;
        }
      }
      return holding;
    });

  return {
    apiKey: apiKey.value.trim(),
    holdings: resolvedHoldings,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="finance-form">
    <div class="form-group">
      <label for="cfg-finance-api-key">API Key</label>
      <input
        id="cfg-finance-api-key"
        v-model="apiKey"
        type="text"
        data-testid="widget-cfg-finance-api-key"
      />
      <p class="help-text">
        Your financeapi.net (YH Finance) API key. Sent server-side with each quote request.
      </p>
    </div>

    <div class="form-group">
      <label id="cfg-finance-holdings-label">Holdings</label>
      <p class="help-text">
        Add the instruments to display. The symbol is required; the label is an optional display
        override and the quantity (optional) contributes to the wallet total.
      </p>

      <div class="holding-rows" data-testid="widget-cfg-finance-holdings">
        <div
          v-for="(holding, index) in holdings"
          :key="index"
          class="holding-row"
          data-testid="widget-cfg-finance-holding-row"
        >
          <div class="holding-fields">
            <div class="holding-field holding-field-symbol">
              <label :for="`cfg-finance-symbol-${index}`">Symbol</label>
              <input
                :id="`cfg-finance-symbol-${index}`"
                v-model="holding.symbol"
                type="text"
                placeholder="AAPL"
                :data-testid="`widget-cfg-finance-symbol-${index}`"
              />
            </div>
            <div class="holding-field">
              <label :for="`cfg-finance-label-${index}`">Label (optional)</label>
              <input
                :id="`cfg-finance-label-${index}`"
                v-model="holding.label"
                type="text"
                :data-testid="`widget-cfg-finance-label-${index}`"
              />
            </div>
            <div class="holding-field holding-field-quantity">
              <label :for="`cfg-finance-quantity-${index}`">Quantity (optional)</label>
              <input
                :id="`cfg-finance-quantity-${index}`"
                v-model="holding.quantity"
                type="number"
                step="any"
                min="0"
                :data-testid="`widget-cfg-finance-quantity-${index}`"
              />
            </div>
          </div>
          <button
            type="button"
            class="btn btn-secondary holding-remove"
            :data-testid="`widget-cfg-finance-holding-remove-${index}`"
            @click="removeHolding(index)"
          >
            Remove
          </button>
        </div>
      </div>

      <button
        type="button"
        class="btn btn-secondary"
        data-testid="widget-cfg-finance-holding-add"
        @click="addHolding"
      >
        Add holding
      </button>
    </div>
  </div>
</template>

<style scoped>
input[type='text'],
input[type='number'] {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-md);
  font-family: inherit;
}

.help-text {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  margin: var(--space-1) 0 var(--space-2);
}

.holding-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}

.holding-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.holding-fields {
  flex: 1;
  display: flex;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.holding-field {
  flex: 1;
  min-width: 8rem;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.holding-field-symbol {
  flex: 2;
  min-width: 10rem;
}

.holding-field-quantity {
  flex: none;
  min-width: 8rem;
}

.holding-field label {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.holding-remove {
  flex: none;
}

@media (max-width: 768px) {
  .holding-row {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
