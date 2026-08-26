<script setup lang="ts">
import { ref } from 'vue';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const immichServerUrl = ref((props.initialConfig.serverUrl as string) || '');
const immichApiKey = ref((props.initialConfig.apiKey as string) || '');
const immichSource = ref<'memories' | 'album'>(
  (props.initialConfig.source as 'memories' | 'album') || 'memories',
);
const immichAlbumId = ref((props.initialConfig.albumId as string) || '');

function buildConfig(): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    serverUrl: immichServerUrl.value,
    apiKey: immichApiKey.value,
    source: immichSource.value,
  };
  if (immichSource.value === 'album') {
    cfg.albumId = immichAlbumId.value;
  }
  return cfg;
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="immich-form">
    <div class="form-group">
      <label for="cfg-immich-server">Immich Server URL</label>
      <input
        id="cfg-immich-server"
        v-model="immichServerUrl"
        type="url"
        data-testid="widget-cfg-immich-server"
      />
    </div>

    <div class="form-group">
      <label for="cfg-immich-key">API Key</label>
      <input
        id="cfg-immich-key"
        v-model="immichApiKey"
        type="text"
        data-testid="widget-cfg-immich-key"
      />
    </div>

    <div class="form-group">
      <label for="cfg-immich-source">Source</label>
      <select
        id="cfg-immich-source"
        v-model="immichSource"
        data-testid="widget-cfg-immich-source"
      >
        <option value="memories">Memories</option>
        <option value="album">Album</option>
      </select>
    </div>

    <div v-if="immichSource === 'album'" class="form-group">
      <label for="cfg-immich-album">Album ID</label>
      <input
        id="cfg-immich-album"
        v-model="immichAlbumId"
        type="text"
        data-testid="widget-cfg-immich-album"
      />
    </div>
  </div>
</template>

<style scoped>
input[type='url'],
input[type='text'],
select {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
  font-family: inherit;
}
</style>
