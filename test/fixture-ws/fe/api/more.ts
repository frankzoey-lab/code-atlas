import { sendEvent } from '../ui/socket';
const BASE = process.env.NEXT_PUBLIC_API_URL;
const { NEXT_PUBLIC_API_URL: DESTRUCTURED } = process.env;

const apiClient = axios.create({ baseURL: process.env.NEXT_PUBLIC_API_URL });

export function viaInstance() {
  return apiClient.get('/items');
}

export function viaRequest() {
  return axios.request({ url: `${BASE}/items`, method: 'GET' });
}

export function viaDestructured() {
  return axios.get(`${DESTRUCTURED}/items/list`);
}

export function wrapper(path: string) {
  return axios.get(`${BASE}${path}`);
}

export function withQuery(qs: string) {
  return axios.get(`${BASE}/items${qs}`);
}

export function reassigned(deep: boolean) {
  let url = `${BASE}/items`;
  if (deep) url = `${BASE}/other/deep`;
  return axios.get(url);
}

export function ternary(flag: boolean) {
  return axios.get(flag ? `${BASE}/items/list` : `${BASE}/inherited/base`);
}

const INIT = { method: 'POST' };
export function fetchWithInit() {
  return fetch(`${BASE}/chat/messages`, INIT);
}

export function mixed(flag: boolean) {
  axios.get(`${BASE}/items/list`);
  return axios.get(flag ? `${BASE}/items/list` : `${BASE}/items`);
}

const LIST = 'list' as string;
export function withFallback() {
  return axios.get(`${BASE}/items/${LIST || 'all'}`);
}

const WITH_DEFAULT = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
export function envDefault() {
  return axios.get(`${WITH_DEFAULT}/items/list`);
}

export function postToChat(kind: string) {
  return axios.post(`${BASE}/chat/${kind}`);
}

export function sameTernary(flag: boolean) {
  return axios.get(flag ? `${BASE}/items/list?x=1` : `${BASE}/items/list`);
}

export function maybeClip(id?: string) {
  return axios.get(`${BASE}/clip/${id ?? ''}`);
}

class Paths {
  get nested() {
    const pick = () => {
      return 'x';
    };
    pick();
    return `${BASE}/items/list`;
  }

  get branchy() {
    if (Math.random() > 1) return `${BASE}/items`;
    return `${BASE}/items/list`;
  }
}
const paths = new Paths();
export function viaNestedGetter() {
  return axios.get(paths.nested);
}
export function viaBranchyGetter() {
  return axios.get(paths.branchy);
}

declare function unresolvedUrl(): string;
export function halfTernary(flag: boolean) {
  return axios.get(flag ? `${BASE}/items/list` : unresolvedUrl());
}

function relay(ev: string) {
  sendEvent(ev);
}
export function relayJoin() {
  relay('join-room');
}
