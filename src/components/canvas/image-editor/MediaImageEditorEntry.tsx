'use client';
import { Component, lazy, Suspense } from 'react';
import { EditorLoadScreen } from './ImageEditorEntry';
import type { MediaImageEditorProps } from './MediaImageEditor';
const load = () => import('./MediaImageEditor').then(module => ({default:module.MediaImageEditor}));
export class MediaImageEditorEntry extends Component<MediaImageEditorProps,{failed:boolean}> {
  state={failed:false};
  private Editor=lazy(load);
  static getDerivedStateFromError(){return {failed:true};}
  private retry=()=>{this.Editor=lazy(load);this.setState({failed:false});};
  render(){const Editor=this.Editor;const shell=<EditorLoadScreen imageUrl={this.props.imageUrl} returnLabel={this.props.returnLabel??'Back to images'} onClose={this.props.onClose} failed={this.state.failed} onRetry={this.retry}/>;
    return this.state.failed?shell:<Suspense fallback={shell}><Editor {...this.props}/></Suspense>;}
}
