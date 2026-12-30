from __future__ import annotations

from typing import Optional

from ..repo import BaseRepo, OrderRepo, make_repo
from shop import pricing


class OrderService:
    """Places orders.

    Long description.
    """

    fallback: Optional[OrderRepo] = None

    def __init__(self, repo: OrderRepo, client=None):
        self.repo = repo
        self.backup = make_repo()
        self.client = client

    async def place(self, item: str, qty: int = 1) -> int:
        price = pricing.price_of(item)
        self._check(qty)
        await self.repo.save(item)
        self.backup.touch()
        self.fallback.save(item)
        self.client.get(item)
        return price * qty

    def _check(self, qty):
        def positive(n):
            return clamp(n)

        return positive(qty)

    @property
    def store(self) -> OrderRepo:
        return self.repo

    @classmethod
    def default(cls) -> "OrderService":
        return cls(OrderRepo())


def clamp(n):
    return max(n, 0)
