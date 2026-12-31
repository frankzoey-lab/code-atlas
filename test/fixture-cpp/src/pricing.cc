#include "shop/cart.h"

namespace shop {
static int Clamp(int v) { return v > 100 ? 100 : v; }
int Discount(int price) { return Clamp(price); }
}  // namespace shop
