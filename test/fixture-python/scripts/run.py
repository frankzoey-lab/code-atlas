import shop.pricing
from shop.services import OrderService as Service


def job(anything, collection):
    svc = Service.default()
    svc.store.save("a")
    anything.purge_all()
    collection.find_one({})
    shop.pricing.price_of("a")
    [svc.place(i) for i in range(3)]


def main():
    Thread(target=job).start()


if __name__ == "__main__":
    main()
