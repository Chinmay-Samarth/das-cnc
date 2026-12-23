import axios from 'axios';

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  // baseURL: import.meta.env.VITE_API_URL || 'https://das-cnc.onrender.com/api',
  withCredentials: false,
});

const MAX_429_RETRIES = 3;

function retryDelayMs(error, attempt) {
  const header = error.response?.headers?.['retry-after'];
  const fromHeader = Number(header);
  if (Number.isFinite(fromHeader) && fromHeader > 0) {
    return Math.min(fromHeader * 1000, 15000);
  }
  // 1.5s, 3s, 6s — stay under the 60s rate-limit window without hammering
  return Math.min(1500 * 2 ** attempt, 8000);
}

export const DATA_CHANGED_EVENT = 'app:data-changed';

const READ_METHODS = new Set(['get', 'head', 'options']);

api.interceptors.response.use(
  (response) => {
    const method = String(response.config?.method || 'get').toLowerCase();
    if (!READ_METHODS.has(method) && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(DATA_CHANGED_EVENT, { detail: { url: response.config?.url } }));
    }
    return response;
  },
  async (error) => {
    const status = error.response?.status;
    const config = error.config;
    if (!config || status !== 429) {
      return Promise.reject(error);
    }

    const attempt = Number(config.__retry429 || 0);
    if (attempt >= MAX_429_RETRIES) {
      return Promise.reject(error);
    }

    config.__retry429 = attempt + 1;
    const wait = retryDelayMs(error, attempt);
    await new Promise((resolve) => setTimeout(resolve, wait));
    return api.request(config);
  }
);

export default api;
