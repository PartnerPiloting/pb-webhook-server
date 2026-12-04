// The coach's Client emails page - the queue of emails that go to all clients
// (backend routes/clientEmailRoutes.js). Authenticated like every other portal call.
import axios from 'axios';
import { getBackendBase, getAuthenticatedHeaders } from './api';

const base = () => `${getBackendBase()}/api/client-emails`;
const opts = (timeout = 30000) => ({ timeout, headers: getAuthenticatedHeaders() });

export const getClientEmails = async () => (await axios.get(base(), opts(60000))).data;
export const getClientEmail = async (slug) => (await axios.get(`${base()}/${encodeURIComponent(slug)}`, opts())).data;

// Each action returns { success, message } - the message says exactly what changed.
const act = async (path, body = {}) => {
  try { return (await axios.post(`${base()}/${path}`, body, opts(90000))).data; }
  catch (e) { return (e.response && e.response.data) || { success: false, message: e.message }; }
};
const on = (slug, action, body) => act(`${encodeURIComponent(slug)}/${action}`, body);
export const sendClientEmailNext = (slug) => on(slug, 'next');
export const holdClientEmail = (slug) => on(slug, 'hold');
export const releaseClientEmail = (slug) => on(slug, 'release');
export const moveClientEmail = (slug, position) => on(slug, 'move', { position });
export const testClientEmails = () => act('test');
export const startClientEmails = () => act('start');
export const stopClientEmails = () => act('stop');
