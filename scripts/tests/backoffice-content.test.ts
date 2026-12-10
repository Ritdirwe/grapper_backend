import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createTestDataSource } from './helpers/disposable-database';
import { AdminCatalogReadService } from '../../src/contexts/ops/admin/application/services/admin-catalog-read.service';
import { PostService } from '../../src/contexts/community/social/application/services/post.service';
import { CommentService } from '../../src/contexts/community/social/application/services/comment.service';
import { LikeService } from '../../src/contexts/community/social/application/services/like.service';
import { ShareService } from '../../src/contexts/community/social/application/services/share.service';
import { AuditWriterService } from '../../src/infrastructure/audit/application/audit-writer.service';
import { User } from '../../src/contexts/identity/domain/entities/user.entity';
import { RefreshToken } from '../../src/contexts/identity/domain/entities/refresh-token.entity';
import { Profile } from '../../src/contexts/identity/user-management/domain/entities/profile.entity';
import { ProviderProfile } from '../../src/contexts/identity/user-management/domain/entities/provider-profile.entity';
import { VerificationRequest } from '../../src/contexts/identity/user-management/domain/entities/verification-request.entity';
import { Post } from '../../src/contexts/community/social/domain/entities/post.entity';
import { Comment } from '../../src/contexts/community/social/domain/entities/comment.entity';
import { Like } from '../../src/contexts/community/social/domain/entities/like.entity';
import { Share } from '../../src/contexts/community/social/domain/entities/share.entity';
import { Hashtag } from '../../src/contexts/community/social/domain/entities/hashtag.entity';
import { PostVisibility, ContentModerationStatus } from '../../src/contexts/community/social/domain/value-objects/social-enums.vo';
import { UserFollow } from '../../src/contexts/identity/user-management/domain/entities/user-follow.entity';
import { AuditLog } from '../../src/contexts/ops/reporting/domain/entities/audit-log.entity';
import { Service } from '../../src/contexts/marketplace/service-catalog/domain/entities/service.entity';
import { UserRole, UserStatus } from '../../src/contexts/identity/domain/value-objects/user-role.vo';

const ENTITIES = [
  User, RefreshToken, Profile, ProviderProfile, VerificationRequest, UserFollow,
  Post, Comment, Like, Share, Hashtag, AuditLog,
];

test('PostgreSQL social moderation: hidden content absent from every public path', {
  skip: !process.env.BACKOFFICE_TEST_DATABASE_URL,
}, async () => {
  const source = await createTestDataSource(ENTITIES);
  try {
    await source.synchronize(true);
    const userRepo = source.getRepository(User);
    const postRepo = source.getRepository(Post);
    const commentRepo = source.getRepository(Comment);
    const catalog = new AdminCatalogReadService(
      source.getRepository(Service),
      postRepo, commentRepo, source, new AuditWriterService(),
    );
    const posts = new PostService(
      postRepo, source.getRepository(Like), source.getRepository(UserFollow), source.getRepository(Hashtag),
    );
    const comments = new CommentService(commentRepo, postRepo, source.getRepository(Like));
    const likes = new LikeService(source.getRepository(Like), postRepo, commentRepo);
    const shares = new ShareService(source.getRepository(Share), postRepo);

    async function seedUser(email: string) {
      return userRepo.save(userRepo.create({
        email, passwordHash: 'secret-hash-value', role: UserRole.USER,
        status: UserStatus.ACTIVE, emailVerified: true,
      } as any) as unknown as User);
    }
    const actor = await seedUser('moderator@example.com');
    const author = await seedUser('author@example.com');
    const other = await seedUser('other@example.com');

    async function seedPost(content: string) {
      return postRepo.save(postRepo.create({
        userId: author.id, content, visibility: PostVisibility.PUBLIC,
        moderationStatus: ContentModerationStatus.VISIBLE, version: 1,
        likesCount: 0, commentsCount: 0, sharesCount: 0,
      } as any) as unknown as Post);
    }
    const p1 = await seedPost('Public post one');
    const p2 = await seedPost('Public post two');
    const c1 = await commentRepo.save(commentRepo.create({
      postId: p1.id, userId: other.id, content: 'Nice post', moderationStatus: ContentModerationStatus.VISIBLE, version: 1,
    } as any) as unknown as Comment);
    const c2 = await commentRepo.save(commentRepo.create({
      postId: p1.id, userId: author.id, content: 'Thanks!', moderationStatus: ContentModerationStatus.VISIBLE, version: 1,
    } as any) as unknown as Comment);
    await postRepo.update(p1.id, { commentsCount: 2 });

    const auditCount = async (targetType: string) =>
      (await source.query(`SELECT count(*)::int AS c FROM audit_logs WHERE target_type = $1`, [targetType]))[0].c;

    // Admin lists see everything, with author emails masked by permission.
    const postList = await catalog.listPosts({ page: 1, limit: 20 }, []);
    assert.equal(postList.meta.total, 2);
    assert.ok(postList.data.every((p: any) => p.authorEmail === null));
    const identified = await catalog.listPosts({ page: 1, limit: 20 }, ['ops.user-management.read']);
    assert.ok(identified.data.some((p: any) => p.authorEmail === 'author@example.com'));
    assert.ok(!JSON.stringify(postList).includes('secret-hash-value'));

    // Hide p2: gone from feed/trending/detail for others; author still sees own.
    await catalog.moderate('post', p2.id, {
      action: 'hide', reason: 'Harassment', expectedVersion: 1,
    }, { userId: actor.id, requestId: randomUUID() });
    const otherFeed = await posts.getFeed(other.id, 1, 20);
    assert.ok(otherFeed.data.some((p) => p.id === p1.id));
    assert.ok(!otherFeed.data.some((p) => p.id === p2.id), 'hidden post absent from feed');
    const trending = await posts.getTrendingPosts({ currentUserId: other.id, page: 1, limit: 20 });
    assert.ok(!trending.data.some((p) => p.id === p2.id));
    await assert.rejects(posts.findById(p2.id, other.id), (e: any) => e.getStatus() === 404);
    assert.equal((await posts.findById(p2.id, author.id)).id, p2.id, 'author still sees own hidden post');

    // Interactions blocked on hidden content.
    await assert.rejects(comments.create(p2.id, other.id, { content: 'hi' } as any), (e: any) => e.getStatus() === 404);
    await assert.rejects(likes.likePost(p2.id, other.id, {} as any), (e: any) => e.getStatus() === 404);
    await assert.rejects(shares.sharePost(p2.id, other.id, {} as any), (e: any) => e.getStatus() === 404);

    // Restore brings it back everywhere.
    const restoredPost = await catalog.moderate('post', p2.id, {
      action: 'restore', reason: 'Context added', expectedVersion: 2,
    }, { userId: actor.id });
    assert.equal(restoredPost.moderationStatus, 'visible');
    assert.equal((await posts.findById(p2.id, other.id)).id, p2.id);

    // Comments: hide c1 -> public list excludes it and post count recounts.
    await catalog.moderate('comment', c1.id, {
      action: 'hide', reason: 'Spam link', expectedVersion: 1,
    }, { userId: actor.id });
    const visibleComments = await comments.getPostComments(p1.id, other.id, 1, 20);
    assert.deepEqual(visibleComments.map((c) => c.id), [c2.id]);
    const p1After = await postRepo.findOne({ where: { id: p1.id } });
    assert.equal(p1After!.commentsCount, 1, 'comments_count recounts visible comments');
    await assert.rejects(likes.likeComment(c1.id, other.id, {} as any), (e: any) => e.getStatus() === 404);
    await assert.rejects(comments.reply(c1.id, other.id, { content: 'reply' } as any), (e: any) => e.getStatus() === 404);

    // Stale version conflicts with no extra audit.
    const auditsBefore = await auditCount('comment');
    await assert.rejects(
      catalog.moderate('comment', c1.id, { action: 'restore', reason: 'retry', expectedVersion: 1 }, { userId: actor.id }),
      (error: any) => error.getStatus() === 409,
    );
    assert.equal(await auditCount('comment'), auditsBefore);

    // Remove p1: tombstone for staff, 404 for everyone publicly (incl. author).
    const currentP1 = await postRepo.findOne({ where: { id: p1.id } });
    const removed = await catalog.moderate('post', p1.id, {
      action: 'remove', reason: 'Severe policy violation', expectedVersion: currentP1!.version ?? 1,
    }, { userId: actor.id });
    assert.equal(removed.moderationStatus, 'removed');
    assert.equal((await catalog.getPostDetail(p1.id, [])).moderationStatus, 'removed');
    await assert.rejects(posts.findById(p1.id, author.id), (e: any) => e.getStatus() === 404);
    await assert.rejects(
      catalog.moderate('post', p1.id, { action: 'restore', reason: 'undo', expectedVersion: removed.version }, { userId: actor.id }),
      (error: any) => error.getStatus() === 409,
    );

    // Legacy delete endpoint tombstones comments too (row remains).
    await catalog.tombstoneLegacy('comment', c2.id, actor.id);
    const c2After = await commentRepo.findOne({ where: { id: c2.id } });
    assert.ok(c2After, 'legacy delete keeps tombstone row');
    assert.equal(c2After!.moderationStatus, ContentModerationStatus.REMOVED);
  } finally {
    await source.dropDatabase().catch(() => undefined);
    await source.destroy();
  }
});
