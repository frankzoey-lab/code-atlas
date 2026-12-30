#pragma once

namespace shop {

class Base {
 public:
  void Touch() {}
};

struct Store {
  virtual ~Store() = default;
  virtual int Price(int id) = 0;
};

}  // namespace shop
