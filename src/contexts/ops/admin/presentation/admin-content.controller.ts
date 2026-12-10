import { Body, Controller, Get, Param, ParseUUIDPipe, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@common/decorators/current-user.decorator';
import { StaffPermissions } from '@common/decorators/staff-permissions.decorator';
import { AuthUser } from '@shared/types/auth-user.type';
import { VerifiedStaffContext } from '@shared/contracts/staff-session.contract';
import {
  AdminCommentCatalogQueryDto,
  AdminPostCatalogQueryDto,
  ModerateContentDto,
} from '../application/dto/admin-catalog.dto';
import { AdminCatalogReadService } from '../application/services/admin-catalog-read.service';

/** Global administrative social content (posts/comments) and moderation. */
@ApiTags('Admin Content')
@ApiBearerAuth()
@Controller('admin/content')
export class AdminContentController {
  constructor(private readonly catalog: AdminCatalogReadService) {}

  @Get('posts')
  @StaffPermissions('ops.admin.post-list.read')
  @ApiOperation({ summary: 'List all posts for administration (paginated)' })
  listPosts(
    @Query() query: AdminPostCatalogQueryDto,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.catalog.listPosts(query, request.staff?.permissions ?? []);
  }

  @Get('posts/:id')
  @StaffPermissions('ops.admin.post-list.read')
  @ApiOperation({ summary: 'Get post detail for administration' })
  getPost(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.catalog.getPostDetail(id, request.staff?.permissions ?? []);
  }

  @Put('posts/:id/moderate')
  @StaffPermissions('ops.admin.content.delete')
  @ApiOperation({ summary: 'Hide, restore or remove a post' })
  moderatePost(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ModerateContentDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.catalog.moderate('post', id, dto, {
      userId: user.id, requestId: request.id, permissions: request.staff?.permissions ?? [],
    });
  }

  @Get('comments')
  @StaffPermissions('ops.admin.post-list.read')
  @ApiOperation({ summary: 'List all comments for administration (paginated)' })
  listComments(
    @Query() query: AdminCommentCatalogQueryDto,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.catalog.listComments(query, request.staff?.permissions ?? []);
  }

  @Get('comments/:id')
  @StaffPermissions('ops.admin.post-list.read')
  @ApiOperation({ summary: 'Get comment detail for administration' })
  getComment(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: { staff?: VerifiedStaffContext },
  ) {
    return this.catalog.getCommentDetail(id, request.staff?.permissions ?? []);
  }

  @Put('comments/:id/moderate')
  @StaffPermissions('ops.admin.content.delete')
  @ApiOperation({ summary: 'Hide, restore or remove a comment' })
  moderateComment(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ModerateContentDto,
    @Req() request: { staff?: VerifiedStaffContext; id?: string },
  ) {
    return this.catalog.moderate('comment', id, dto, {
      userId: user.id, requestId: request.id, permissions: request.staff?.permissions ?? [],
    });
  }
}
