#include "logger.h"
#include "shop/cart.h"

using namespace shop;

class FakeStore : public Store {
 public:
  int Price(int id) override { return id; }
};

template <typename T>
void Drain(T& out) {
  out.Flush();
  out.Reset();
}

TEST_F(FakeStore, ReturnsId) { Price(3); }

int main() {
  auto store = std::make_unique<FakeStore>();
  Cart cart(store.get());
  cart.Add(1);
  auto on_done = [&](int n) { cart.Add(n, 2); };
  on_done(1);
  return cart.Total();
}
