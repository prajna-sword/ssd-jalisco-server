import { Controller, MessageEvent, Post, Query, Req, Res, Sse, UnauthorizedException } from '@nestjs/common';
import express from 'express';
import { Observable, finalize, interval, map, merge } from 'rxjs';
import { SseService } from './sse.service';

@Controller('sse')
export class SseController {
  // In production, store tickets in Redis with a 30s TTL
  private tickets = new Map<string, { userId: string; tabId: string; expiresAt: number }>();

  constructor(private readonly sseService: SseService) { }

  // @UseGuards(JwtAuthGuard)
  @Post('ticket')
  createTicket(@Req() req: any, @Query('tabId') tabId: string) {
    if (!tabId) throw new UnauthorizedException('tabId is required');

    const ticket = crypto.randomUUID();
    this.tickets.set(ticket, {
      userId: 'req.user.id',
      tabId,
      expiresAt: Date.now() + 30_000, // 30 seconds
    });

    return { ticket };
  }

  @Sse('stream')
  stream(
    @Query('ticket') ticket: string,
    @Req() req: express.Request,
    @Res() res: express.Response,
  ): Observable<MessageEvent> {
    const session = this.tickets.get(ticket);
    this.tickets.delete(ticket); // Single-use

    if (!session || session.expiresAt < Date.now()) {
      throw new UnauthorizedException('Invalid or expired SSE ticket');
    }

    const { userId, tabId } = session;

    // Crucial for Nginx/proxies to prevent response buffering
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-cache, no-transform');

    // Clean up when the browser closes the tab or loses connection
    req.on('close', () => {
      this.sseService.removeConnection(userId, tabId);
    });

    // 1. User-specific message stream
    const userStream$ = this.sseService.addConnection(userId, tabId);

    // 2. Heartbeat stream emitting every 25 seconds (under typical 60s proxy timeouts)
    const heartbeat$ = interval(25_000).pipe(
      map(
        () =>
          ({
            type: 'ping',
            data: { timestamp: Date.now() },
          }) as MessageEvent,
      ),
    );

    // 3. Merge both streams and clean up when either completes or client disconnects
    return merge(userStream$, heartbeat$).pipe(
      finalize(() => this.sseService.removeConnection(userId, tabId)),
    );
  }
}
