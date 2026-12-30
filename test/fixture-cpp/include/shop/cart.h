// Copyright 2026 Someone. All rights reserved.

#pragma once
#include <memory>
#include <string>
#include "shop/store.h"

namespace shop {

class Logger;

/// A shopping cart.
class SHOP_EXPORT Cart : public Base {
 public:
  explicit Cart(Store* store);
  int Total() const;
  int Count() const { return count_; }
  void Add(int id);
  void Add(int id, int qty);

 private:
  int refs_ GUARDED_BY(mu_);
  int count_ = 0;
  Store* const store_;
  std::unique_ptr<Store> backup_;
  Logger* logger_;
};

SHOP_API int Discount(int price);

}  // namespace shop
