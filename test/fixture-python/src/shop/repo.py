class BaseRepo:
    def touch(self):
        pass


class OrderRepo(BaseRepo):
    def save(self, item):
        super().touch()

    def purge_all(self):
        pass


def make_repo() -> OrderRepo:
    return OrderRepo()
