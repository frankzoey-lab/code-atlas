/* 헤더 없이 정의만 있는 코드 (디컴파일 결과 · 빌드 매크로) */

int * __thiscall Engine::state(Engine *this)

{
  return Engine::seed(this);
}

char Engine::broken(Engine *this)

{
  if ((broken(std::pair<int,int>const&)::flag == '\0') &&
     (seed(this), broken(std::pair<int,int>const&)::flag != 0)) {
    return 1;
  }
  return Engine::seed(this);
}

int Engine::seed(Engine *this)

{
  return core::(anonymous_namespace)::next(3) + ABS(2);
}

int core::(anonymous_namespace)::next(int n)

{
  return n;
}

int Vec::ABS(int n)

{
  return n;
}
