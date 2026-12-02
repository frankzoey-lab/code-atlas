import { ExternalDto } from 'external-dto';
import * as base from './base';
import { Columns, MethodsOnly, Mixin } from './base';
import { NOTE_KEYS } from './keys';
import { Body, Column, Controller, IntersectionType, Get, IsOptional, OmitType, Patch, PartialType, PickType, Post, Query } from './decorators';

export class CreateOrderDto {
  item!: string;
  qty!: number;
  note?: string;
}

export class UpdateOrderDto extends PartialType(OmitType(CreateOrderDto, ['note'])) {
  @IsOptional()
  memo?: string;
}

export class OrderKeyDto extends PickType(CreateOrderDto, ['item']) {}

// 가져온 타입(MidDto)의 조상이 mapped 이고 뒤에 선언돼도 필드를 다 푼다
export class PatchMidDto extends PartialType(MidDto) {}

export class MidDto extends KeyBaseDto {
  qty!: number;
}

export class KeyBaseDto extends PickType(CreateOrderDto, ['item']) {}

export class OrderNoNoteDto extends OmitType(CreateOrderDto, ['note'] as const) {}

const DYN_KEYS = Object.keys({ note: 1 });
export class OrderDynDto extends OmitType(CreateOrderDto, DYN_KEYS) {}

export class OrderNoNote2Dto extends OmitType(CreateOrderDto, NOTE_KEYS) {}

export class ExtPartialDto extends PartialType(ExternalDto) {}

export class ChildOfExtDto extends ExtPartialDto {
  note!: string;
}

export class ExtChildDto extends ExternalDto {
  note!: string;
}

export class OrderRecord extends MethodsOnly {
  id!: string;
  item!: string;
  qty!: number;
}

export class OrderWithColumns extends base.Columns {
  id!: string;
}

export class OrderMixed extends Mixin(Columns) {
  id!: string;
}

export class OrderPagedDto extends IntersectionType(CreateOrderDto, ExternalDto) {}

export class OrderEntity {
  @Column()
  status = 'active';
  id!: string;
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

  @Patch(':id')
  update(@Body() dto: UpdateOrderDto): OrderKeyDto {
    return { item: dto.item ?? '' };
  }

  @Post('dyn')
  dyn(@Body() dto: OrderDynDto): OrderDto {
    return { id: '', item: '', qty: dto ? 0 : 1 };
  }

  @Post('child')
  child(@Body() dto: ChildOfExtDto): OrderDto {
    return { id: dto.note, item: '', qty: 0 };
  }

  @Post('paged')
  paged(@Body() dto: OrderPagedDto): OrderDto {
    return { id: '', item: dto.item, qty: 0 };
  }

  @Get(':id')
  one(@Body('id') id: string): OrderDto {
    return { id, item: '', qty: 0 };
  }
}
