#include "shop/cart.h"
#include "logger.h"

namespace shop {

static int Clamp(int v) { return v < 0 ? 0 : v; }

Cart::Cart(Store* store) : store_(store) {}

// Sum of every price.
int Cart::Total() const {
  int sum = 0;
  for (int i = 0; i < Count(); i++) sum += store_->Price(i) + backup_->Price(i);
  logger_->Write("total");
  return Discount(Clamp(sum));
}

void Cart::Add(int id) { Add(id, 1); }

void Cart::Add(int id, int qty) {
  std::string size = std::to_string(id);
  size.length();
  Touch();
  count_ += qty;
}

}  // namespace shop
