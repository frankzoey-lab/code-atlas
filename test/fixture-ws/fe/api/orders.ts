const BASE = process.env.NEXT_PUBLIC_API_URL;

interface Order {
  id: string;
  item: string;
  qty: number;
  price: number;
}

interface OrderLite {
  id: string;
  item: string;
}

export async function createOrder(item: string) {
  const { data } = await axios.post(`${BASE}/orders`, { item, count: 1 });
  return data as Order;
}

export async function listOrders(page: number) {
  const res = await axios.get<OrderLite[]>(`${BASE}/orders`, { params: { page } });
  return res.data;
}

export async function getOrder(id: string) {
  const res = await axios.get(`${BASE}/orders/${id}`);
  return res.data as Order;
}

export async function createOrderLoose(extra: object) {
  return axios.post(`${BASE}/orders`, { item: 'x', qty: 1, ...extra });
}

export async function updateOrder(id: string, qty: number) {
  return axios.patch(`${BASE}/orders/${id}`, { qty });
}

interface OrderInput {
  item: string;
  qty?: number;
}

export async function createOrderTyped(input: OrderInput) {
  return axios.post(`${BASE}/orders`, input);
}

export async function createOrderAny(input: object) {
  return axios.post(`${BASE}/orders`, input as Record<string, unknown>);
}

export async function createOrderBuilt(item: string) {
  const body = { item };
  body['qty'] = 2;
  return axios.post(`${BASE}/orders`, body);
}

export async function firstOrders() {
  const res = await axios.get<OrderLite>(`${BASE}/orders`);
  return res.data;
}

export async function getOrderPart(id: string) {
  const res = await axios.get(`${BASE}/orders/${id}`);
  return res.data.items as Order;
}

export async function getOrderShadow(id: string) {
  const { data } = await axios.get(`${BASE}/orders/${id}`);
  return [data].map((data) => data as Order);
}

export async function listOrdersUmi(page: number) {
  return request.post(`${BASE}/orders`, { data: { item: 'x', qty: 1 }, params: { page } });
}

export async function createOrderDyn() {
  return axios.post(`${BASE}/orders/dyn`, { item: 'x' });
}

export async function createOrderChecked(item: string) {
  const body = { item, qty: 1 };
  if (body.qty >= 1) body.qty += 0;
  return axios.post(`${BASE}/orders`, body);
}

export async function createOrderEnvelope() {
  return axios.post(`${BASE}/orders`, { data: 1, params: 2 });
}

export async function createChild() {
  return axios.post(`${BASE}/orders/child`, { page: 1, note: 'x' });
}

export async function createPaged() {
  return axios.post(`${BASE}/orders/paged`, { item: 'x', qty: 1, page: 1 });
}
