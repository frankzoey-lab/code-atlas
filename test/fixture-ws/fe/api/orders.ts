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
