import { Injectable } from '@angular/core';
import { HttpEvent, HttpHandler, HttpInterceptor, HttpRequest, HttpResponse } from '@angular/common/http';
import { Observable, tap } from 'rxjs';

import { CfHealthService } from '../services/cf-health.service';

/** Reports success/failure of the UI's own /api requests to CfHealthService (no extra traffic). */
@Injectable()
export class CfHealthInterceptor implements HttpInterceptor {
  constructor(private health: CfHealthService) {}

  intercept(req: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
    if (!req.url.includes('/api/')) { return next.handle(req); }
    return next.handle(req).pipe(
      tap({
        next: (ev) => {
          if (ev instanceof HttpResponse) {
            this.health.report(true);
            if (req.url.includes('/api/v2/dashboard')) { this.health.reportDashboard(ev.body); }
          }
        },
        error: () => this.health.report(false),
      })
    );
  }
}
