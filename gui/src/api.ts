/**
 * Simple fetch-based API client for the admin backend.
 * All calls go through the Vite dev proxy (/api -> http://localhost:8080).
 */

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: unknown,
  ) {
    super(`API error ${status}`);
    this.name = 'ApiError';
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const opts: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  if (!res.ok) {
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    throw new ApiError(res.status, parsed);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

// --- Setup ---
export function getSetupStatus() {
  return request<{ setupComplete: boolean }>('GET', '/api/setup/status');
}

export function postSetup(data: {
  username: string;
  password: string;
  timezone: string;
  unitSystem: string;
}) {
  return request<{ id: number; username: string }>('POST', '/api/setup', data);
}

// --- Auth ---
export function postLogin(data: { username: string; password: string }) {
  return request<{ username: string }>('POST', '/api/login', data);
}

export function postLogout() {
  return request<void>('POST', '/api/logout');
}

export function getMe() {
  return request<{ username: string }>('GET', '/api/me');
}

// --- Devices ---
export interface Device {
  id: number;
  name: string;
  resolutionWidth: number;
  resolutionHeight: number;
  orientation: string;
  colorMode: string;
  createdAt: string;
}

export interface DeviceWithKey extends Device {
  apiKey: string;
}

export function listDevices() {
  return request<Device[]>('GET', '/api/devices');
}

export function getDevice(id: number) {
  return request<Device>('GET', `/api/devices/${id}`);
}

export function createDevice(data: {
  name: string;
  resolutionWidth: number;
  resolutionHeight: number;
  orientation: string;
  colorMode: string;
}) {
  return request<DeviceWithKey>('POST', '/api/devices', data);
}

export function updateDevice(
  id: number,
  data: {
    name?: string;
    resolutionWidth?: number;
    resolutionHeight?: number;
    orientation?: string;
    colorMode?: string;
  },
) {
  return request<Device>('PATCH', `/api/devices/${id}`, data);
}

export function deleteDevice(id: number) {
  return request<void>('DELETE', `/api/devices/${id}`);
}

export function regenerateApiKey(id: number) {
  return request<DeviceWithKey>('POST', `/api/devices/${id}/regenerate-key`);
}
