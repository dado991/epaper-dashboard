<script setup lang="ts">
import { ref } from 'vue';
import { checkHomeAssistantConnection } from '../../api';

// A single editable entity row. `entityId` is required; `label` and `icon` are
// optional overrides. Mirrors HAEntityConfig on the backend
// (backend/src/modules/widgets/providers/homeAssistant.ts).
interface EntityRow {
  entityId: string;
  label: string;
  icon: string;
}

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const baseUrl = ref((props.initialConfig.baseUrl as string) || '');
const token = ref((props.initialConfig.token as string) || '');

// Pre-populate the entity rows from initialConfig. Each stored entity carries
// an entityId plus optional label/icon; the editor keeps them as strings so the
// inputs bind cleanly, and buildConfig() drops the empty optionals on save.
function toRow(entity: unknown): EntityRow {
  const e = (entity as Record<string, unknown>) || {};
  return {
    entityId: typeof e.entityId === 'string' ? e.entityId : '',
    label: typeof e.label === 'string' ? e.label : '',
    icon: typeof e.icon === 'string' ? e.icon : '',
  };
}

const initialEntities = Array.isArray(props.initialConfig.entities)
  ? (props.initialConfig.entities as unknown[]).map(toRow)
  : [];

// Always start with at least one row so the editor is usable for a new widget.
const entities = ref<EntityRow[]>(initialEntities.length ? initialEntities : [emptyRow()]);

function emptyRow(): EntityRow {
  return { entityId: '', label: '', icon: '' };
}

function addEntity() {
  entities.value.push(emptyRow());
}

function removeEntity(index: number) {
  entities.value.splice(index, 1);
  // Keep at least one row present for editing.
  if (entities.value.length === 0) {
    entities.value.push(emptyRow());
  }
}

// Connection check (Req 1.6): verify the base URL + token reach a working Home
// Assistant instance via the backend ping helper, mirroring the connection-test
// UX in ImmichForm. The token is sent server-side and never echoed back.
const connectionTesting = ref(false);
const connectionResult = ref<{ ok: boolean; error?: string } | null>(null);

async function testConnection() {
  if (!baseUrl.value || !token.value) return;
  connectionTesting.value = true;
  connectionResult.value = null;
  try {
    connectionResult.value = await checkHomeAssistantConnection(baseUrl.value, token.value);
  } catch (err) {
    connectionResult.value = {
      ok: false,
      error: err instanceof Error ? err.message : 'Connection check failed',
    };
  } finally {
    connectionTesting.value = false;
  }
}

// Emits the HomeAssistantConfig contract: baseUrl, token, and an ordered
// entities list. Only entities with a non-empty entityId are kept, and the
// optional label/icon are omitted when blank so the stored config stays lean.
function buildConfig(): Record<string, unknown> {
  const resolvedEntities = entities.value
    .map((row) => ({
      entityId: row.entityId.trim(),
      label: row.label.trim(),
      icon: row.icon.trim(),
    }))
    .filter((row) => row.entityId.length > 0)
    .map((row) => {
      const entity: Record<string, unknown> = { entityId: row.entityId };
      if (row.label) {
        entity.label = row.label;
      }
      if (row.icon) {
        entity.icon = row.icon;
      }
      return entity;
    });

  return {
    baseUrl: baseUrl.value.trim(),
    token: token.value,
    entities: resolvedEntities,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="home-assistant-form">
    <div class="form-group">
      <label for="cfg-ha-base-url">Home Assistant URL</label>
      <input
        id="cfg-ha-base-url"
        v-model="baseUrl"
        type="url"
        placeholder="http://192.168.1.10:8123"
        data-testid="widget-cfg-ha-base-url"
      />
    </div>

    <div class="form-group">
      <label for="cfg-ha-token">Long-lived access token</label>
      <input id="cfg-ha-token" v-model="token" type="text" data-testid="widget-cfg-ha-token" />
      <div class="connection-test">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="connectionTesting || !baseUrl || !token"
          data-testid="widget-ha-test-connection-btn"
          @click="testConnection"
        >
          {{ connectionTesting ? 'Testing...' : 'Test connection' }}
        </button>
        <div v-if="connectionResult" class="connection-test-result">
          <span
            v-if="connectionResult.ok"
            class="test-success"
            data-testid="widget-ha-connection-success"
          >
            &#x2713; Connected
          </span>
          <span v-else class="test-error" data-testid="widget-ha-connection-error">
            &#x2717; {{ connectionResult.error || 'Connection failed' }}
          </span>
        </div>
      </div>
    </div>

    <div class="form-group">
      <label id="cfg-ha-entities-label">Entities</label>
      <p class="help-text">
        Add the Home Assistant entities to display. The entity ID is required; the label and icon
        are optional overrides.
      </p>

      <div class="entity-rows" data-testid="widget-cfg-ha-entities">
        <div
          v-for="(entity, index) in entities"
          :key="index"
          class="entity-row"
          data-testid="widget-cfg-ha-entity-row"
        >
          <div class="entity-fields">
            <div class="entity-field entity-field-id">
              <label :for="`cfg-ha-entity-id-${index}`">Entity ID</label>
              <input
                :id="`cfg-ha-entity-id-${index}`"
                v-model="entity.entityId"
                type="text"
                placeholder="sensor.living_room_temperature"
                :data-testid="`widget-cfg-ha-entity-id-${index}`"
              />
            </div>
            <div class="entity-field">
              <label :for="`cfg-ha-entity-label-${index}`">Label (optional)</label>
              <input
                :id="`cfg-ha-entity-label-${index}`"
                v-model="entity.label"
                type="text"
                :data-testid="`widget-cfg-ha-entity-label-${index}`"
              />
            </div>
            <div class="entity-field">
              <label :for="`cfg-ha-entity-icon-${index}`">Icon (optional)</label>
              <input
                :id="`cfg-ha-entity-icon-${index}`"
                v-model="entity.icon"
                type="text"
                placeholder="lightbulb"
                :data-testid="`widget-cfg-ha-entity-icon-${index}`"
              />
            </div>
          </div>
          <button
            type="button"
            class="btn btn-secondary entity-remove"
            :data-testid="`widget-cfg-ha-entity-remove-${index}`"
            @click="removeEntity(index)"
          >
            Remove
          </button>
        </div>
      </div>

      <button
        type="button"
        class="btn btn-secondary"
        data-testid="widget-cfg-ha-entity-add"
        @click="addEntity"
      >
        Add entity
      </button>
    </div>
  </div>
</template>

<style scoped>
input[type='url'],
input[type='text'] {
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

.connection-test {
  margin-top: var(--space-2);
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.connection-test-result {
  font-size: var(--font-sm);
}

.test-success {
  color: var(--color-success);
}

.test-error {
  color: var(--color-danger);
}

.entity-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}

.entity-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.entity-fields {
  flex: 1;
  display: flex;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.entity-field {
  flex: 1;
  min-width: 8rem;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.entity-field-id {
  flex: 2;
  min-width: 12rem;
}

.entity-field label {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.entity-remove {
  flex: none;
}

@media (max-width: 768px) {
  .entity-row {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
