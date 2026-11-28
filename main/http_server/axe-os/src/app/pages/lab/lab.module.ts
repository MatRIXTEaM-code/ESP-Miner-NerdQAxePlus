import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NbCardModule, NbButtonModule, NbIconModule } from '@nebular/theme';
import { LabComponent } from './lab.component';

@NgModule({
  declarations: [LabComponent],
  imports: [CommonModule, FormsModule, NbCardModule, NbButtonModule, NbIconModule],
  exports: [LabComponent],
})
export class LabModule { }
