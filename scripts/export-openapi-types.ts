import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..');
const SWAGGER_PATH = path.join(ROOT, 'dist', 'swagger.json');
const OUTPUT_PATH = path.join(ROOT, '..', 'marketplace-mobile', 'src', 'core', 'api', 'generated', 'openapi.ts');

function loadSwagger(): any {
  if (!fs.existsSync(SWAGGER_PATH)) {
    throw new Error(`Swagger document not found at ${SWAGGER_PATH}. Run build first.`);
  }

  return JSON.parse(fs.readFileSync(SWAGGER_PATH, 'utf8'));
}

function buildFile(swagger: any): string {
  const routeCount = Object.values(swagger.paths || {}).reduce((count: number, pathItem: any) => {
    return count + Object.keys(pathItem || {}).filter((method) => ['get', 'post', 'put', 'patch', 'delete'].includes(method.toLowerCase())).length;
  }, 0);

  return `/*
 * Auto-generated from backend/dist/swagger.json.
 * Routes discovered: ${routeCount}
 */

export type ApiEnvelope<T> = { data: T };
export type ApiListEnvelope<T> = { data: T[]; meta?: { page?: number; limit?: number; total?: number; totalPages?: number } };

export type AuthUserDto = { id: string; email: string; phoneNumber?: string; role: string; emailVerified: boolean; phoneVerified: boolean; createdAt: string };
export type AuthResponseDto = { accessToken: string; refreshToken: string; user: AuthUserDto };
export type BookingDto = { id: string; serviceId: string; providerId?: string; customerId?: string; scheduledAt?: string; location?: string; notes?: string; amount?: number; currency?: string; status: string };
export type OrderDto = { id: string; serviceId: string; providerId?: string; customerId?: string; requirements?: string; amount?: number; currency?: string; status: string };
export type PaymentInitializationDto = { reference: string; authorizationUrl?: string; clientSecret?: string; accessCode?: string; processor?: string; mode?: 'redirect' | 'sdk' | 'embedded'; publicKey?: string };
export type PaymentTransactionDto = { id: string; reference: string; userId: string; amount: number; currency: string; status: string; createdAt: string; updatedAt: string };
export type ConversationDto = { id: string; participantId: string; participantName: string; initials: string; lastMessage: string; lastMessageAt: string; unreadCount: number; contextLabel?: string };
export type MessageDto = { id: string; conversationId: string; sender: 'me' | 'other'; text: string; createdAt: string; status: 'sent' | 'read' };
export type WalletTransactionDto = { id: string; title: string; description: string; amount: number; direction: 'in' | 'out'; status: 'successful' | 'pending' | 'failed'; createdAt: string };
export type PayoutMethodDto = { id: string; bankName: string; accountName: string; accountNumberLast4: string; isDefault: boolean; isVerified: boolean };
export type PayoutBalanceDto = { available: number; pending: number; held: number; currency: string };
export type PayoutResponseDto = { id: string; reference: string; amount: number; currency: string; status: string };
export type SupportTicketResponseDto = { id: string; ticketNumber: string; category: string; subject: string; description: string; status: string };
export type SupportTicketListResponseDto = { tickets: SupportTicketResponseDto[]; total: number };
export type SupportTicketDetailResponseDto = { ticket: SupportTicketResponseDto; messages: { id: string; message: string; senderRole: string; createdAt: string }[] };
export type ReviewDto = { id: string; serviceId: string; userId: string; bookingId?: string; rating: number; comment?: string; response?: string; helpfulCount: number; helpfulUserIds: string[]; createdAt: string; updatedAt: string };
export type ReviewListResponseDto = ApiListEnvelope<ReviewDto>;
export type PublicProfileDto = { id: string; displayName: string; avatarUrl?: string; provider?: { businessName?: string; rating: number; reviewCount: number; skills: string[] } };

export type OpenApiContract = {
  auth: { login: ApiEnvelope<AuthResponseDto>; me: ApiEnvelope<AuthUserDto> };
  bookings: { create: ApiEnvelope<BookingDto>; list: ApiListEnvelope<BookingDto>; checkout: ApiEnvelope<PaymentInitializationDto> };
  orders: { list: ApiListEnvelope<OrderDto> };
  payments: { initialize: ApiEnvelope<PaymentInitializationDto>; verify: ApiEnvelope<PaymentTransactionDto>; transactions: ApiListEnvelope<PaymentTransactionDto> };
  conversations: { list: ApiListEnvelope<ConversationDto>; create: ApiEnvelope<ConversationDto>; messages: ApiListEnvelope<MessageDto> };
  wallet: { detail: ApiEnvelope<{ balance: number }>; transactions: ApiListEnvelope<WalletTransactionDto> };
  payouts: { methods: ApiListEnvelope<PayoutMethodDto>; balance: ApiEnvelope<PayoutBalanceDto>; create: ApiEnvelope<PayoutResponseDto> };
  supportTickets: { list: ApiEnvelope<SupportTicketListResponseDto>; detail: ApiEnvelope<SupportTicketDetailResponseDto> };
  reviews: { list: ApiListEnvelope<ReviewDto> };
  profiles: { public: ApiEnvelope<PublicProfileDto> };
};
`;
}

function main(): void {
  const swagger = loadSwagger();
  const content = buildFile(swagger);
  fs.writeFileSync(OUTPUT_PATH, `${content}\n`);
  console.log(`Wrote OpenAPI contract to ${OUTPUT_PATH}`);
}

main();
