import { Body, Controller, Get, IsOptional, Post, Query } from './decorators';

export class CreateOrderDto {
  item!: string;
  qty!: number;
  note?: string;
}

export class ListOrdersQuery {
  page!: number;
  size?: number;
  @IsOptional()
  sort!: string;
  order = 'asc';
}

export class OrderDto {
  id!: string;
  item!: string;
  qty!: number;
}

@Controller('orders')
export class OrdersController {
  @Post()
  create(@Body() dto: CreateOrderDto): Promise<OrderDto> {
    return Promise.resolve({ id: dto.item, item: dto.item, qty: dto.qty });
  }

  @Get()
  list(@Query() q: ListOrdersQuery): Promise<OrderDto[]> {
    return Promise.resolve(q.page ? [] : []);
  }

  @Get(':id')
  one(@Body('id') id: string): OrderDto {
    return { id, item: '', qty: 0 };
  }
}
