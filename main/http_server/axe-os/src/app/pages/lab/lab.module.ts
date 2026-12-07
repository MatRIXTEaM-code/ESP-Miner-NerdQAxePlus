import { NgModule } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NbCardModule, NbButtonModule, NbIconModule } from '@nebular/theme';
import { LabComponent } from './lab.component';
import { WallComponent } from './wall.component';
import { GuideComponent } from './guide.component';

@NgModule({
  declarations: [LabComponent, WallComponent, GuideComponent],
  imports: [CommonModule, FormsModule, NbCardModule, NbButtonModule, NbIconModule, TranslateModule],
  exports: [LabComponent, WallComponent, GuideComponent],
})
export class LabModule { }
