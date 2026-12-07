import { confirmLeave } from '../utils/unsaved';
import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';

import { PagesComponent } from './pages.component';
import { NotFoundComponent } from '../@theme/components';
import { HomeShellComponent } from './home/home-shell.component';
import { SettingsComponent } from './settings/settings.component';
import { InfluxdbComponent } from './influxdb/influxdb.component';
import { SystemComponent } from './system/system.component';
import { SwarmComponent } from './swarm/swarm.component';
import { AlertComponent } from './alert/alert.component';
import { SecurityComponent } from './security/security.component';
import { CanSwarmComponent } from './can-swarm/can-swarm.component';
import { LabComponent } from './lab/lab.component';
import { WallComponent } from './lab/wall.component';
import { GuideComponent } from './lab/guide.component';

const routes: Routes = [{
  path: '',
  component: PagesComponent,
  children: [
    {
      path: '',
      redirectTo: 'home',
      pathMatch: 'full',
    },
    {
      path: 'home',
      component: HomeShellComponent
    },
    {
      path: 'settings',
      component: SettingsComponent,
      canDeactivate: [() => confirmLeave()]
    },
    {
      path: 'influxdb',
      component: InfluxdbComponent
    },
    {
      path: 'system',
      component: SystemComponent
    },
    {
      path: 'swarm',
      component: SwarmComponent
    },
    {
      path: 'alert',
      component: AlertComponent
    },
    {
      path: 'security',
      component: SecurityComponent
    },
    {
      path: 'lab',
      component: LabComponent
    },
    {
      path: 'wall',
      component: WallComponent
    },
    {
      path: 'guide',
      component: GuideComponent
    },
    {
      path: 'can-fleet',
      component: CanSwarmComponent
    },
    {
      path: '**',
      component: NotFoundComponent,
    },

  ],
}];

@NgModule({
  imports: [RouterModule.forChild(routes)],
  exports: [RouterModule],
})
export class PagesRoutingModule {
}
