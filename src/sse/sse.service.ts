import { Injectable } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';

@Injectable()
export class SseService {
      // Key format: `${userId}:${tabId}` TODO -- redis cache
    private connections = new Map<string, Subject<MessageEvent>>();

    addConnection(userId: string, tabId: string): Observable<MessageEvent> {
        const key = `${userId}:${tabId}`;

        // Clean up any stale stream with the same key (e.g., on rapid page reload)
        this.removeConnection(userId, tabId);

        const subject = new Subject<MessageEvent>();
        this.connections.set(key, subject);
        return subject.asObservable();
    }

    removeConnection(userId: string, tabId: string): void {
        const key = `${userId}:${tabId}`;
        const subject = this.connections.get(key);
        if (subject) {
            subject.complete();
            this.connections.delete(key);
        }
    }

    sendToTab(userId: string, tabId: string, data: any, type = 'message'): boolean {
        const subject = this.connections.get(`${userId}:${tabId}`);
        if (!subject) return false;

        subject.next({ data, type } as MessageEvent);
        return true;
    }

    sendToAllUserTabs(userId: string, data: any, type = 'message'): void {
        const prefix = `${userId}:`;
        for (const [key, subject] of this.connections.entries()) {
            if (key.startsWith(prefix)) {
                subject.next({ data, type } as MessageEvent);
            }
        }
    }
}
