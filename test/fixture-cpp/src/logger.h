#pragma once
namespace shop {
class Logger {
 public:
  void Write(const char* text) {}
};
class Printer {
 public:
  void Flush() {}
  void Reset() {}
};
class Socket {
 public:
  void Reset() {}
};
}  // namespace shop
